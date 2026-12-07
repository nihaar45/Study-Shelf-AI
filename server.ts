import 'dotenv/config';
import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';
import {
  buildRobotsTxt,
  buildSitemapXml,
  injectSeoAndPrerenderIntoHtml,
  resolveConfiguredAppUrl,
} from './src/utils/seoLogic.ts';
import {
  requireAuth,
  type AuthenticatedRequest,
} from './server/auth.ts';
import {
  classifyAiError,
  IdempotentRequestDeduper,
  redactSensitiveText,
  runWithAiAbortSignal,
} from './server/aiRetryPolicy.ts';
import {
  answerQuestionFromDocument,
  extractPlannerMaterialsWithGemini,
  extractSamplePaperBlueprintWithGemini,
  generateChapterNoteDraftFromDocument,
  generateFlashcardsFromDocument,
  generateMindMapFromDocument,
  generatePictureCompositionIllustration,
  generateQuizFromDocument,
  generateSamplePaperFromDocuments,
  markReviewedSamplePaperAnswers,
  searchLearningResourcesWithWeb,
  transcribeAnswerSheetImages,
  type SamplePaperSourceDocument,
} from './server/gemini.ts';
import {
  COMPOSITION_IMAGE_ID_PATTERN,
  readCompositionSvgById,
} from './server/pictureCompositionMedia.ts';
import { parsePdfBuffer } from './server/pdf.ts';
import { fetchImageAsDataUrl } from './server/webSearch.ts';
import { clampFlashcardCount } from './src/utils/flashcardLogic.ts';
import { normalizeMindMapDetailLevel } from './src/utils/mindMapLogic.ts';
import {
  PLANNER_UPLOAD_LIMITS,
  validatePlannerOrBlueprintFile,
} from './src/utils/examPlannerLogic.ts';
import {
  detectImageFormatFromBuffer,
  MAX_ANSWER_PHOTO_BYTES,
  MAX_ANSWER_PHOTOS,
} from './src/utils/samplePaperCheckLogic.ts';
import { validateSamplePaperMarkRange } from './src/utils/samplePaperLogic.ts';
import {
  calculateQuizScore,
  isValidDifficultyLevel,
  MAX_PDF_SIZE_BYTES,
  normalizeDifficulty,
  validateQuizQuestionCount,
  validateQuizQuestionRange,
} from './src/utils/studyLogic.ts';
import type {
  ChapterNoteFormat,
  ChatMessage,
  DifficultyLevel,
  MindMapDetailLevel,
  MissedQuizFocusItem,
  NumericRange,
  QuizQuestion,
  ResourceFocus,
  SamplePaper,
  SamplePaperMarkingItem,
  SamplePaperMarksEachOverrides,
  SamplePaperQuestionMix,
  SamplePaperSectionCounts,
  SamplePaperTranscriptionItem,
} from './src/types.ts';

const PORT = 3000;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_PDF_SIZE_BYTES,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const isPdf =
      file.mimetype === 'application/pdf' ||
      file.mimetype === 'application/x-pdf' ||
      file.originalname.toLowerCase().endsWith('.pdf');
    if (!isPdf) {
      cb(new Error('Only PDF files (.pdf) are allowed.'));
      return;
    }
    cb(null, true);
  },
});

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_ANSWER_PHOTO_BYTES,
    files: MAX_ANSWER_PHOTOS,
  },
  fileFilter: (_req, file, cb) => {
    const mime = (file.mimetype || '').toLowerCase();
    const isSupported =
      mime === 'image/jpeg' ||
      mime === 'image/jpg' ||
      mime === 'image/png' ||
      mime === 'image/webp';
    if (!isSupported) {
      cb(new Error('Only JPG, PNG, or WebP answer sheet photos are allowed.'));
      return;
    }
    cb(null, true);
  },
});

const studyDocumentUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: PLANNER_UPLOAD_LIMITS.pdfMaxBytes,
    files: 1,
  },
});

async function prepareUploadedMaterialForGemini(file: Express.Multer.File): Promise<{
  text?: string;
  image?: { buffer: Buffer; mimeType: 'image/jpeg' | 'image/png' | 'image/webp' };
}> {
  const check = validatePlannerOrBlueprintFile({
    name: file.originalname || '',
    size: file.size || file.buffer?.length || 0,
    type: file.mimetype,
  });
  if (!check.valid) {
    throw new Error(check.error);
  }
  if (check.category === 'pdf') {
    const parsed = await parsePdfBuffer(file.buffer);
    return { text: parsed.text };
  }
  if (check.category === 'image') {
    const mimeType = detectImageFormatFromBuffer(file.buffer);
    if (!mimeType) {
      throw new Error(`File "${file.originalname}" is not a valid PNG, JPG, or WebP image.`);
    }
    return { image: { buffer: file.buffer, mimeType } };
  }
  const decoded = file.buffer.toString('utf8').trim();
  if (!decoded) {
    throw new Error(`Uploaded text file "${file.originalname}" is empty.`);
  }
  return { text: decoded };
}

const aiRequestDeduper = new IdempotentRequestDeduper({
  ttlMs: 90_000,
  maxEntries: 300,
});

function resolveIdempotencyKey(
  req: AuthenticatedRequest,
  namespace: string,
  bodyKey?: string,
): string | null {
  const headerKey = req.header('x-idempotency-key')?.trim();
  const rawKey = headerKey || (typeof bodyKey === 'string' ? bodyKey.trim() : '');
  if (!rawKey) return null;
  const uid = req.user?.userId || 'anon';
  return `${uid}:${namespace}:${rawKey.slice(0, 140)}`;
}

function sendAiErrorResponse(
  res: express.Response,
  err: unknown,
  fallbackMessage: string,
) {
  if (res.headersSent || res.writableEnded) return;
  const classified = classifyAiError(err);
  if (classified.category === 'cancelled') {
    res.status(499).json({
      error: classified.userMessage,
      category: classified.category,
      retryable: false,
    });
    return;
  }
  if (classified.retryable && classified.retryAfterMs && classified.retryAfterMs >= 1000) {
    res.setHeader('Retry-After', String(Math.ceil(classified.retryAfterMs / 1000)));
  }
  const message = redactSensitiveText(classified.userMessage || fallbackMessage);
  res.status(classified.httpStatus).json({
    error: message,
    category: classified.category,
    retryable: classified.retryable,
    ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
  });
}

async function runTrackedAiRequest<T>(
  req: AuthenticatedRequest,
  res: express.Response,
  options: {
    namespace: string;
    bodyIdempotencyKey?: string;
    run: () => Promise<T>;
  },
): Promise<{ value: T; deduped: boolean }> {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      controller.abort(new Error('Request was cancelled.'));
    }
  };
  res.on('close', onClose);
  const dedupeKey = resolveIdempotencyKey(
    req,
    options.namespace,
    options.bodyIdempotencyKey,
  );
  try {
    return await aiRequestDeduper.run(dedupeKey, () =>
      runWithAiAbortSignal(controller.signal, options.run),
    );
  } finally {
    res.off('close', onClose);
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '6mb' }));
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    next();
  });

  app.get('/robots.txt', (_req, res) => {
    const configuredAppUrl = resolveConfiguredAppUrl(process.env.APP_URL);
    res.type('text/plain; charset=utf-8').send(buildRobotsTxt(configuredAppUrl));
  });

  app.get('/sitemap.xml', (_req, res) => {
    const configuredAppUrl = resolveConfiguredAppUrl(process.env.APP_URL);
    res.type('application/xml; charset=utf-8').send(buildSitemapXml(configuredAppUrl));
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'Study Shelf AI',
      database: 'firebase-firestore',
    });
  });

  // --- Stateless PDF Text Extraction (client saves extracted document into Firebase Firestore) ---
  app.post('/api/pdf/extract', requireAuth, (req: AuthenticatedRequest, res) => {
    upload.single('file')(req, res, async (uploadErr) => {
      if (uploadErr) {
        res.status(400).json({
          error:
            uploadErr instanceof Error
              ? uploadErr.message
              : 'PDF upload failed validation.',
        });
        return;
      }

      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'Please select a PDF file to upload.' });
        return;
      }

      try {
        const parsed = await parsePdfBuffer(file.buffer);
        res.status(200).json({
          fileName: file.originalname,
          fileSizeBytes: file.size,
          pageCount: parsed.pageCount,
          extractedText: parsed.text,
          excerpt: parsed.excerpt,
        });
      } catch (err) {
        res.status(422).json({
          error:
            err instanceof Error
              ? err.message
              : 'Unable to extract text from the uploaded PDF.',
        });
      }
    });
  });

  // --- AI PDF Assistant (Grounded Q&A using server-side Gemini API key) ---
  app.post('/api/ai/ask', requireAuth, async (req: AuthenticatedRequest, res) => {
    const { title, subject, extractedText, pageCount, history, question } = req.body as {
      title?: string;
      subject?: string;
      extractedText?: string;
      pageCount?: number;
      history?: ChatMessage[];
      question?: string;
    };

    const cleanQuestion = question?.trim();
    if (!cleanQuestion || cleanQuestion.length < 2) {
      res.status(400).json({ error: 'Please enter a valid question about your PDF.' });
      return;
    }
    if (cleanQuestion.length > 2000) {
      res.status(400).json({ error: 'Question must be under 2,000 characters.' });
      return;
    }
    if (!extractedText || !extractedText.trim()) {
      res.status(400).json({ error: 'Document content is required to answer questions.' });
      return;
    }

    const safePageCount =
      typeof pageCount === 'number' && Number.isFinite(pageCount) && pageCount >= 1
        ? Math.min(5000, Math.round(pageCount))
        : undefined;

    const safeHistory: ChatMessage[] = Array.isArray(history)
      ? history
          .filter(
            (m): m is ChatMessage =>
              Boolean(m) &&
              (m.role === 'user' || m.role === 'assistant') &&
              typeof m.content === 'string' &&
              m.content.trim().length > 0,
          )
          .slice(-8)
          .map((m) => ({
            id: typeof m.id === 'string' ? m.id : '',
            documentId: typeof m.documentId === 'string' ? m.documentId : '',
            role: m.role,
            content: m.content.trim().slice(0, 1200),
            grounded: Boolean(m.grounded),
            createdAt: typeof m.createdAt === 'string' ? m.createdAt : '',
          }))
      : [];

    try {
      const { value: aiResult } = await runTrackedAiRequest(req, res, {
        namespace: 'ask',
        run: () =>
          answerQuestionFromDocument({
            title: title?.trim() || 'Study Document',
            subject: subject?.trim() || 'General',
            extractedText,
            pageCount: safePageCount,
            history: safeHistory,
            question: cleanQuestion,
          }),
      });

      res.json({
        answer: aiResult.answer,
        grounded: aiResult.grounded,
        citations: aiResult.citations,
      });
    } catch (err) {
      sendAiErrorResponse(
        res,
        err,
        'Unable to answer question with Gemini AI right now.',
      );
    }
  });

  // --- AI Quiz Generator & Grading ---
  app.post('/api/ai/quiz', requireAuth, async (req: AuthenticatedRequest, res) => {
    const {
      title,
      subject,
      extractedText,
      questionCount,
      questionRange,
      difficulty,
      focusTopics,
      missedQuestions,
    } = req.body as {
      title?: string;
      subject?: string;
      extractedText?: string;
      questionCount?: number;
      questionRange?: Partial<NumericRange>;
      difficulty?: DifficultyLevel;
      focusTopics?: string[];
      missedQuestions?: MissedQuizFocusItem[];
    };

    let validatedRange: NumericRange | undefined;
    let validatedCount: number | undefined;

    if (questionRange !== undefined && questionRange !== null) {
      if (typeof questionRange !== 'object') {
        res.status(400).json({ error: 'Question range must include minimum and maximum counts.' });
        return;
      }
      const rangeCheck = validateQuizQuestionRange(questionRange.min, questionRange.max);
      if (!rangeCheck.valid) {
        res.status(400).json({ error: rangeCheck.error });
        return;
      }
      validatedRange = { min: rangeCheck.min, max: rangeCheck.max };
    } else {
      const countCheck = validateQuizQuestionCount(questionCount ?? 5);
      if (!countCheck.valid) {
        res.status(400).json({ error: countCheck.error });
        return;
      }
      validatedCount = countCheck.count;
    }

    if (
      difficulty !== undefined &&
      (typeof difficulty !== 'string' || !isValidDifficultyLevel(difficulty.trim().toLowerCase()))
    ) {
      res.status(400).json({ error: 'Difficulty mode must be easy, medium, or hard.' });
      return;
    }
    if (!extractedText || !extractedText.trim()) {
      res.status(400).json({ error: 'Document content is required to generate a quiz.' });
      return;
    }

    const safeDifficulty = normalizeDifficulty(difficulty);
    const safeFocusTopics = Array.isArray(focusTopics)
      ? focusTopics
          .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          .map((t) => t.trim().slice(0, 120))
          .slice(0, 8)
      : undefined;
    const safeMissedQuestions = Array.isArray(missedQuestions)
      ? missedQuestions
          .filter(
            (m): m is MissedQuizFocusItem =>
              Boolean(m) &&
              typeof m.prompt === 'string' &&
              m.prompt.trim().length > 0 &&
              typeof m.topic === 'string' &&
              m.topic.trim().length > 0,
          )
          .map((m) => ({
            prompt: m.prompt.trim().slice(0, 320),
            topic: m.topic.trim().slice(0, 120),
            correctAnswer:
              typeof m.correctAnswer === 'string'
                ? m.correctAnswer.trim().slice(0, 200)
                : '',
          }))
          .slice(0, 8)
      : undefined;

    try {
      const { value: questions } = await runTrackedAiRequest(req, res, {
        namespace: 'quiz',
        run: () =>
          generateQuizFromDocument({
            title: title?.trim() || 'Study Document',
            subject: subject?.trim() || 'General',
            extractedText,
            questionCount: validatedCount,
            questionRange: validatedRange,
            difficulty: safeDifficulty,
            focusTopics: safeFocusTopics,
            missedQuestions: safeMissedQuestions,
          }),
      });
      res.json({
        questions,
        difficulty: safeDifficulty,
        questionCount: questions.length,
        ...(validatedRange ? { questionRange: validatedRange } : {}),
      });
    } catch (err) {
      sendAiErrorResponse(
        res,
        err,
        'Unable to generate quiz questions with Gemini AI.',
      );
    }
  });

  app.post('/api/quizzes/grade', requireAuth, (req: AuthenticatedRequest, res) => {
    const { questions, selectedAnswers } = req.body as {
      questions?: QuizQuestion[];
      selectedAnswers?: number[];
    };

    if (!Array.isArray(questions) || questions.length === 0) {
      res.status(400).json({ error: 'Invalid quiz submission payload.' });
      return;
    }
    if (!Array.isArray(selectedAnswers) || selectedAnswers.length !== questions.length) {
      res.status(400).json({ error: 'Please answer all questions before submitting.' });
      return;
    }

    const graded = calculateQuizScore(questions, selectedAnswers);
    res.status(200).json(graded);
  });

  // --- AI Flashcards Extractor (key terms & definitions from study document) ---
  app.post('/api/ai/flashcards', requireAuth, async (req: AuthenticatedRequest, res) => {
    const { title, subject, extractedText, cardCount, focusTopics, missedQuestions } =
      req.body as {
        title?: string;
        subject?: string;
        extractedText?: string;
        cardCount?: number;
        focusTopics?: string[];
        missedQuestions?: MissedQuizFocusItem[];
      };

    const count = clampFlashcardCount(cardCount ?? 10);
    if (!extractedText || !extractedText.trim()) {
      res.status(400).json({ error: 'Document content is required to extract flashcards.' });
      return;
    }

    const safeFocusTopics = Array.isArray(focusTopics)
      ? focusTopics
          .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          .map((t) => t.trim().slice(0, 120))
          .slice(0, 8)
      : undefined;
    const safeMissedQuestions = Array.isArray(missedQuestions)
      ? missedQuestions
          .filter(
            (m): m is MissedQuizFocusItem =>
              Boolean(m) &&
              typeof m.prompt === 'string' &&
              m.prompt.trim().length > 0 &&
              typeof m.topic === 'string' &&
              m.topic.trim().length > 0,
          )
          .map((m) => ({
            prompt: m.prompt.trim().slice(0, 320),
            topic: m.topic.trim().slice(0, 120),
            correctAnswer:
              typeof m.correctAnswer === 'string'
                ? m.correctAnswer.trim().slice(0, 200)
                : '',
          }))
          .slice(0, 8)
      : undefined;

    try {
      const { value: cards } = await runTrackedAiRequest(req, res, {
        namespace: 'flashcards',
        run: () =>
          generateFlashcardsFromDocument({
            title: title?.trim() || 'Study Document',
            subject: subject?.trim() || 'General',
            extractedText,
            cardCount: count,
            focusTopics: safeFocusTopics,
            missedQuestions: safeMissedQuestions,
          }),
      });
      res.json({ cards });
    } catch (err) {
      sendAiErrorResponse(
        res,
        err,
        'Unable to extract flashcards from this document right now.',
      );
    }
  });

  // --- AI Mind Map Generator (hierarchical topic map from study document) ---
  app.post('/api/ai/mind-map', requireAuth, async (req: AuthenticatedRequest, res) => {
    const { title, subject, extractedText, detailLevel } = req.body as {
      title?: string;
      subject?: string;
      extractedText?: string;
      detailLevel?: MindMapDetailLevel;
    };

    if (
      detailLevel !== undefined &&
      detailLevel !== 'overview' &&
      detailLevel !== 'detailed'
    ) {
      res.status(400).json({ error: 'Detail level must be overview or detailed.' });
      return;
    }

    if (!extractedText || !extractedText.trim()) {
      res.status(400).json({ error: 'Document content is required to create a mind map.' });
      return;
    }

    try {
      const { value: mindMap } = await runTrackedAiRequest(req, res, {
        namespace: 'mind-map',
        run: () =>
          generateMindMapFromDocument({
            title: title?.trim() || 'Study Document',
            subject: subject?.trim() || 'General',
            extractedText,
            detailLevel: normalizeMindMapDetailLevel(detailLevel),
          }),
      });
      res.json({ mindMap });
    } catch (err) {
      sendAiErrorResponse(
        res,
        err,
        'Unable to generate a mind map from this document right now.',
      );
    }
  });

  // --- AI Exam Planner: Optional Syllabus / Exam Date Sheet Extraction ---
  app.post('/api/ai/exam-planner/extract', requireAuth, (req: AuthenticatedRequest, res) => {
    studyDocumentUpload.single('file')(req, res, async (uploadErr) => {
      if (uploadErr) {
        res.status(400).json({
          error:
            uploadErr instanceof Error
              ? uploadErr.message
              : `Upload failed validation. Supported: ${PLANNER_UPLOAD_LIMITS.acceptedExtensionsLabel}.`,
        });
        return;
      }

      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'Please choose a syllabus or exam date sheet file to upload.' });
        return;
      }

      const rawKind = typeof req.body?.kind === 'string' ? req.body.kind.trim().toLowerCase() : '';
      const kind: 'syllabus' | 'datesheet' = rawKind === 'datesheet' ? 'datesheet' : 'syllabus';

      try {
        const prepared = await prepareUploadedMaterialForGemini(file);
        const { value: draft } = await runTrackedAiRequest(req, res, {
          namespace: 'exam-planner-extract',
          run: () =>
            extractPlannerMaterialsWithGemini({
              kind,
              fileName: file.originalname || `${kind}.pdf`,
              ...prepared,
            }),
        });
        res.json({ draft });
      } catch (err) {
        sendAiErrorResponse(
          res,
          err,
          'Unable to extract details from the uploaded file.',
        );
      }
    });
  });

  // --- AI Sample Paper: Optional Blueprint Extraction ---
  app.post('/api/ai/sample-paper/extract-blueprint', requireAuth, (req: AuthenticatedRequest, res) => {
    studyDocumentUpload.single('file')(req, res, async (uploadErr) => {
      if (uploadErr) {
        res.status(400).json({
          error:
            uploadErr instanceof Error
              ? uploadErr.message
              : `Blueprint upload failed validation. Supported: ${PLANNER_UPLOAD_LIMITS.acceptedExtensionsLabel}.`,
        });
        return;
      }

      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'Please select a blueprint file to upload.' });
        return;
      }

      try {
        const prepared = await prepareUploadedMaterialForGemini(file);
        const { value: blueprint } = await runTrackedAiRequest(req, res, {
          namespace: 'sample-paper-blueprint',
          run: () =>
            extractSamplePaperBlueprintWithGemini({
              fileName: file.originalname || 'blueprint',
              ...prepared,
            }),
        });
        res.json({ blueprint });
      } catch (err) {
        sendAiErrorResponse(
          res,
          err,
          'Unable to extract the uploaded blueprint.',
        );
      }
    });
  });

  // --- AI Sample Paper Generator (multi-chapter or description-driven, custom counts, mark ranges, blueprints & options) ---
  app.post('/api/ai/sample-paper', requireAuth, async (req: AuthenticatedRequest, res) => {
    const {
      generationId,
      title,
      totalMarks,
      markRange,
      difficulty,
      description,
      sectionCounts,
      marksEach,
      topicWeights,
      paperOptions,
      documents,
      deferPictures,
    } = req.body as {
      generationId?: string;
      title?: string;
      totalMarks?: number;
      markRange?: Partial<NumericRange>;
      difficulty?: DifficultyLevel;
      description?: string;
      sectionCounts?: Partial<SamplePaperSectionCounts>;
      marksEach?: Partial<SamplePaperMarksEachOverrides>;
      topicWeights?: Array<{ topic: string; weightPercent?: number; marks?: number }>;
      paperOptions?: {
        includeDiagrams?: boolean;
        questionMix?: SamplePaperQuestionMix;
        includeCaseStudies?: boolean;
      };
      documents?: SamplePaperSourceDocument[];
      deferPictures?: boolean;
    };

    const cleanDescription = typeof description === 'string' ? description.trim().slice(0, 1500) : '';
    const hasCustomCounts =
      sectionCounts !== undefined &&
      sectionCounts !== null &&
      typeof sectionCounts === 'object' &&
      Object.values(sectionCounts).some((v) => v !== undefined);

    let validatedMarkRange: NumericRange | undefined;
    if (!hasCustomCounts && markRange !== undefined && markRange !== null) {
      if (typeof markRange !== 'object') {
        res.status(400).json({ error: 'Mark range must include minimum and maximum marks.' });
        return;
      }
      const rangeCheck = validateSamplePaperMarkRange(markRange.min, markRange.max);
      if (!rangeCheck.valid) {
        res.status(400).json({ error: rangeCheck.error });
        return;
      }
      validatedMarkRange = { min: rangeCheck.min, max: rangeCheck.max };
    }

    const marks = totalMarks !== undefined ? Number(totalMarks) : 40;
    if (!hasCustomCounts && !validatedMarkRange && (!Number.isInteger(marks) || marks < 20 || marks > 100)) {
      res.status(400).json({ error: 'Please select a whole-number total marks value between 20 and 100.' });
      return;
    }

    if (
      difficulty !== undefined &&
      (typeof difficulty !== 'string' || !isValidDifficultyLevel(difficulty.trim().toLowerCase()))
    ) {
      res.status(400).json({ error: 'Difficulty mode must be easy, medium, or hard.' });
      return;
    }

    const docList = Array.isArray(documents) ? documents : [];
    const validDocs = docList.filter(
      (d) =>
        d &&
        typeof d.id === 'string' &&
        typeof d.title === 'string' &&
        typeof d.extractedText === 'string' &&
        d.extractedText.trim().length > 0,
    );

    if (docList.length > 0 && validDocs.length === 0) {
      res.status(400).json({ error: 'Selected chapter PDFs must contain readable extracted text.' });
      return;
    }

    const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 140) : '';
    if (validDocs.length === 0 && cleanDescription.length < 5 && cleanTitle.length < 3) {
      res.status(400).json({
        error:
          'Please select at least one chapter PDF, enter a paper title, or add an optional test description.',
      });
      return;
    }

    const safeDifficulty = normalizeDifficulty(difficulty);
    const cleanGenerationId =
      typeof generationId === 'string' && generationId.trim()
        ? generationId.trim().slice(0, 120)
        : undefined;

    const safeTopicWeights = Array.isArray(topicWeights)
      ? topicWeights
          .filter((tw) => tw && typeof tw.topic === 'string' && tw.topic.trim().length > 0)
          .slice(0, 20)
          .map((tw) => ({
            topic: tw.topic.trim().slice(0, 120),
            ...(typeof tw.weightPercent === 'number' && Number.isFinite(tw.weightPercent)
              ? { weightPercent: tw.weightPercent }
              : {}),
            ...(typeof tw.marks === 'number' && Number.isFinite(tw.marks) ? { marks: tw.marks } : {}),
          }))
      : undefined;

    const safePaperOptions =
      paperOptions && typeof paperOptions === 'object'
        ? {
            ...(typeof paperOptions.includeDiagrams === 'boolean'
              ? { includeDiagrams: paperOptions.includeDiagrams }
              : {}),
            ...(paperOptions.questionMix === 'mixed' ||
            paperOptions.questionMix === 'mcq-focused' ||
            paperOptions.questionMix === 'written-focused'
              ? { questionMix: paperOptions.questionMix }
              : {}),
            ...(typeof paperOptions.includeCaseStudies === 'boolean'
              ? { includeCaseStudies: paperOptions.includeCaseStudies }
              : {}),
          }
        : undefined;

    try {
      const { value: samplePaper } = await runTrackedAiRequest(req, res, {
        namespace: 'sample-paper',
        bodyIdempotencyKey: cleanGenerationId,
        run: () =>
          generateSamplePaperFromDocuments({
            generationId: cleanGenerationId,
            title,
            totalMarks: marks,
            markRange: validatedMarkRange,
            difficulty: safeDifficulty,
            description: cleanDescription,
            sectionCounts: hasCustomCounts ? sectionCounts : undefined,
            marksEach: marksEach && typeof marksEach === 'object' ? marksEach : undefined,
            topicWeights: safeTopicWeights,
            paperOptions: safePaperOptions,
            documents: validDocs,
            deferPictures: Boolean(deferPictures),
          }),
      });
      res.json({ samplePaper });
    } catch (err) {
      sendAiErrorResponse(
        res,
        err,
        'Unable to generate sample paper with Gemini AI.',
      );
    }
  });

  // --- AI Sample Paper Picture Composition Artwork Generator (unique per paper/retry, zero embedded text) ---
  app.post('/api/ai/sample-paper/picture', requireAuth, async (req: AuthenticatedRequest, res) => {
    const {
      generationId,
      description,
      subject,
      title,
      prompt,
      imageAlt,
      index,
    } = req.body as {
      generationId?: string;
      description?: string;
      subject?: string;
      title?: string;
      prompt?: string;
      imageAlt?: string;
      index?: number;
    };

    const cleanGenerationId =
      typeof generationId === 'string' && generationId.trim()
        ? generationId.trim().slice(0, 120)
        : `sppic-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    try {
      const { value: illustrated } = await runTrackedAiRequest(req, res, {
        namespace: 'sample-paper-picture',
        bodyIdempotencyKey: cleanGenerationId,
        run: () =>
          generatePictureCompositionIllustration({
            generationId: cleanGenerationId,
            description: typeof description === 'string' ? description.trim().slice(0, 1500) : undefined,
            subject: typeof subject === 'string' ? subject.trim().slice(0, 80) : undefined,
            title: typeof title === 'string' ? title.trim().slice(0, 200) : undefined,
            prompt: typeof prompt === 'string' ? prompt.trim().slice(0, 1000) : undefined,
            imageAlt: typeof imageAlt === 'string' ? imageAlt.trim().slice(0, 240) : undefined,
            index: typeof index === 'number' && Number.isInteger(index) && index >= 0 ? index : 0,
          }),
      });
      res.json(illustrated);
    } catch (err) {
      sendAiErrorResponse(
        res,
        err,
        'Unable to generate the picture composition scene right now. Please try again.',
      );
    }
  });

  // --- Generated Picture Composition SVG Asset Server ---
  app.get('/api/media/composition/:imageId', async (req, res) => {
    const imageId = typeof req.params.imageId === 'string' ? req.params.imageId.trim() : '';
    if (!COMPOSITION_IMAGE_ID_PATTERN.test(imageId)) {
      res.status(400).json({ error: 'Invalid composition image identifier.' });
      return;
    }
    const svg = await readCompositionSvgById(imageId);
    if (!svg) {
      res.status(404).json({ error: 'Picture composition image was not found.' });
      return;
    }
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(svg);
  });

  // --- Safe Authenticated Image Proxy (for PDF embedding & Picture Composition fallback) ---
  app.get('/api/media/image-data', requireAuth, async (req: AuthenticatedRequest, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (!rawUrl) {
      res.status(400).json({ error: 'Missing image url query parameter.' });
      return;
    }
    const result = await fetchImageAsDataUrl(rawUrl);
    if (!result) {
      res.status(404).json({ error: 'Unable to load image bytes from that URL.' });
      return;
    }
    res.json(result);
  });

  // --- AI Web Resource Search (Videos, Tutorials & Guides via Google Search Grounding) ---
  app.post('/api/ai/resources', requireAuth, async (req: AuthenticatedRequest, res) => {
    const { query, focus, documentContext } = req.body as {
      query?: string;
      focus?: ResourceFocus;
      documentContext?: {
        title?: string;
        subject?: string;
        excerpt?: string;
      };
    };

    const cleanQuery = query?.trim();
    if (!cleanQuery || cleanQuery.length < 2) {
      res.status(400).json({ error: 'Please enter a topic or question to search for videos and tutorials.' });
      return;
    }
    if (cleanQuery.length > 500) {
      res.status(400).json({ error: 'Search query must be under 500 characters.' });
      return;
    }

    const safeFocus: ResourceFocus =
      focus === 'video' || focus === 'tutorial' || focus === 'article' ? focus : 'all';

    try {
      const { value: result } = await runTrackedAiRequest(req, res, {
        namespace: 'resources',
        run: () =>
          searchLearningResourcesWithWeb({
            query: cleanQuery,
            focus: safeFocus,
            documentContext:
              documentContext?.title && documentContext?.subject
                ? {
                    title: documentContext.title.trim(),
                    subject: documentContext.subject.trim(),
                    excerpt: documentContext.excerpt?.trim(),
                  }
                : undefined,
          }),
      });
      res.json(result);
    } catch (err) {
      sendAiErrorResponse(
        res,
        err,
        'Unable to search web learning resources right now.',
      );
    }
  });

  // --- AI Chapter Note Draft (Strictly grounded in selected chapter text) ---
  app.post('/api/ai/draft-notes', requireAuth, async (req: AuthenticatedRequest, res) => {
    const { title, subject, chapterLabel, extractedText, pageCount, format, description } =
      req.body as {
        title?: string;
        subject?: string;
        chapterLabel?: string;
        extractedText?: string;
        pageCount?: number;
        format?: ChapterNoteFormat;
        description?: string;
      };

    if (!extractedText || !extractedText.trim()) {
      res.status(400).json({ error: 'Selected chapter content is required to draft notes.' });
      return;
    }

    const safeFormat: ChapterNoteFormat =
      format === 'detailed' ||
      format === 'key-terms' ||
      format === 'exam-prep'
        ? format
        : 'quick-revision';

    const safePageCount =
      typeof pageCount === 'number' && Number.isFinite(pageCount) && pageCount >= 1
        ? Math.min(5000, Math.round(pageCount))
        : undefined;

    const cleanDescription =
      typeof description === 'string' ? description.trim().slice(0, 1000) : undefined;

    try {
      const { value: draft } = await runTrackedAiRequest(req, res, {
        namespace: 'draft-notes',
        run: () =>
          generateChapterNoteDraftFromDocument({
            title: title?.trim() || 'Study Chapter',
            subject: subject?.trim() || 'General',
            chapterLabel: chapterLabel?.trim(),
            extractedText,
            pageCount: safePageCount,
            format: safeFormat,
            ...(cleanDescription ? { description: cleanDescription } : {}),
          }),
      });
      res.json({ draft });
    } catch (err) {
      sendAiErrorResponse(
        res,
        err,
        'Unable to draft chapter notes with Gemini AI right now.',
      );
    }
  });

  // --- AI Handwritten Answer Transcription (Strictly in-memory; never stored on disk/DB) ---
  app.post('/api/ai/sample-paper/transcribe', requireAuth, (req: AuthenticatedRequest, res) => {
    imageUpload.array('images', MAX_ANSWER_PHOTOS)(req, res, async (uploadErr) => {
      if (uploadErr) {
        res.status(400).json({
          error:
            uploadErr instanceof Error
              ? uploadErr.message
              : 'Answer sheet photo upload failed validation.',
        });
        return;
      }

      const files = Array.isArray(req.files) ? req.files : [];
      if (files.length === 0) {
        res.status(400).json({
          error: 'Please upload at least one clear photo of your handwritten answers.',
        });
        return;
      }

      const validatedImages: Array<{
        buffer: Buffer;
        mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
        originalName: string;
      }> = [];

      for (const file of files) {
        if (!file.buffer || file.buffer.length === 0) {
          res.status(400).json({
            error: `Uploaded photo "${file.originalname}" is empty.`,
          });
          return;
        }
        if (file.buffer.length > MAX_ANSWER_PHOTO_BYTES) {
          res.status(400).json({
            error: `Photo "${file.originalname}" exceeds the 8 MB size limit.`,
          });
          return;
        }
        const detectedMime = detectImageFormatFromBuffer(file.buffer);
        if (!detectedMime) {
          res.status(400).json({
            error: `File "${file.originalname}" is not a valid JPG, PNG, or WebP image.`,
          });
          return;
        }
        validatedImages.push({
          buffer: file.buffer,
          mimeType: detectedMime,
          originalName: file.originalname || `page-${validatedImages.length + 1}`,
        });
      }

      let payloadData: {
        paperTitle?: string;
        subject?: string;
        markingGuide?: SamplePaperMarkingItem[];
      };

      try {
        const rawPayload =
          typeof req.body?.payload === 'string' ? req.body.payload : '{}';
        payloadData = JSON.parse(rawPayload) as typeof payloadData;
      } catch {
        res.status(400).json({
          error: 'Invalid sample paper metadata sent with answer photos.',
        });
        return;
      }

      const markingGuide = Array.isArray(payloadData.markingGuide)
        ? payloadData.markingGuide.slice(0, 120)
        : [];
      if (markingGuide.length === 0) {
        res.status(400).json({
          error: 'Marking guide for this sample paper is required before checking answers.',
        });
        return;
      }

      try {
        const { value: transcription } = await runTrackedAiRequest(req, res, {
          namespace: 'sample-paper-transcribe',
          run: () =>
            transcribeAnswerSheetImages({
              paperTitle:
                typeof payloadData.paperTitle === 'string' && payloadData.paperTitle.trim()
                  ? payloadData.paperTitle.trim().slice(0, 140)
                  : 'Sample Question Paper',
              subject:
                typeof payloadData.subject === 'string' && payloadData.subject.trim()
                  ? payloadData.subject.trim().slice(0, 80)
                  : 'General',
              markingGuide,
              images: validatedImages,
            }),
        });
        res.json(transcription);
      } catch (err) {
        sendAiErrorResponse(
          res,
          err,
          'Unable to read handwritten answers right now.',
        );
      }
    });
  });

  // --- AI Rubric-Based Marking for Reviewed Handwritten Answers ---
  app.post('/api/ai/sample-paper/mark', requireAuth, async (req: AuthenticatedRequest, res) => {
    const { paper, reviewedItems, sourceDocuments } = req.body as {
      paper?: SamplePaper;
      reviewedItems?: SamplePaperTranscriptionItem[];
      sourceDocuments?: Array<{
        id: string;
        title: string;
        chapterLabel?: string;
        subject: string;
        pageCount?: number;
        extractedText: string;
      }>;
    };

    if (!paper || typeof paper !== 'object' || !paper.id || !paper.title) {
      res.status(400).json({
        error: 'A valid saved sample paper is required for answer checking.',
      });
      return;
    }

    if (!Array.isArray(reviewedItems)) {
      res.status(400).json({
        error: 'Reviewed transcription items are required for marking.',
      });
      return;
    }

    const cleanSourceDocs = Array.isArray(sourceDocuments)
      ? sourceDocuments
          .filter(
            (d) =>
              d &&
              typeof d.id === 'string' &&
              typeof d.title === 'string' &&
              typeof d.extractedText === 'string',
          )
          .slice(0, 8)
      : [];

    try {
      const { value: result } = await runTrackedAiRequest(req, res, {
        namespace: 'sample-paper-mark',
        run: () =>
          markReviewedSamplePaperAnswers({
            paper,
            reviewedItems: reviewedItems.slice(0, 160),
            sourceDocuments: cleanSourceDocs,
          }),
      });
      res.json({ result });
    } catch (err) {
      sendAiErrorResponse(
        res,
        err,
        'Unable to mark reviewed answers right now.',
      );
    }
  });

  // Ensure unknown /api/* routes or redirected GET requests never fall through to SPA HTML
  const KNOWN_POST_API_PATHS = new Set([
    '/pdf/extract',
    '/ai/ask',
    '/ai/quiz',
    '/quizzes/grade',
    '/ai/flashcards',
    '/ai/mind-map',
    '/ai/exam-planner/extract',
    '/ai/sample-paper',
    '/ai/sample-paper/extract-blueprint',
    '/ai/sample-paper/picture',
    '/ai/sample-paper/transcribe',
    '/ai/sample-paper/mark',
    '/ai/resources',
    '/ai/draft-notes',
  ]);
  app.use('/api', (req, res) => {
    if (KNOWN_POST_API_PATHS.has(req.path) && req.method !== 'POST') {
      res.status(405).json({
        error: `Request method ${req.method} is not valid for /api${req.path} (possibly due to a preview proxy redirect). Please refresh the page and try again.`,
      });
      return;
    }
    res.status(404).json({
      error: `API endpoint /api${req.path} was not found. Please refresh the page and try again.`,
    });
  });

  // Global JSON error handler for Express (e.g. malformed JSON body or payload too large)
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path.startsWith('/api')) {
      const status =
        err && typeof err === 'object' && 'status' in err && typeof (err as { status: unknown }).status === 'number'
          ? (err as { status: number }).status
          : 500;
      const message =
        err instanceof Error ? err.message : 'Unexpected server error occurred.';
      res.status(status).json({ error: message });
      return;
    }
    next(err);
  });

  // --- Vite Dev Middleware / Production Static Serving with Public HTML Prerender ---
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });

    app.get('/', async (req, res, next) => {
      try {
        const indexPath = path.resolve(process.cwd(), 'index.html');
        const template = await fs.readFile(indexPath, 'utf-8');
        const transformed = await vite.transformIndexHtml(req.originalUrl, template);
        const configuredAppUrl = resolveConfiguredAppUrl(process.env.APP_URL);
        const html = injectSeoAndPrerenderIntoHtml(transformed, configuredAppUrl);
        res
          .status(200)
          .set({
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-cache',
          })
          .send(html);
      } catch (err) {
        vite.ssrFixStacktrace(err as Error);
        next(err);
      }
    });

    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    const distIndexPath = path.join(distDir, 'index.html');
    let cachedDistTemplate: string | null = null;
    try {
      cachedDistTemplate = await fs.readFile(distIndexPath, 'utf-8');
    } catch {
      cachedDistTemplate = null;
    }

    app.use(express.static(distDir, { index: false }));
    app.get('*', async (_req, res) => {
      try {
        const template = cachedDistTemplate ?? (await fs.readFile(distIndexPath, 'utf-8'));
        const configuredAppUrl = resolveConfiguredAppUrl(process.env.APP_URL);
        const html = injectSeoAndPrerenderIntoHtml(template, configuredAppUrl);
        res
          .status(200)
          .set({
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'public, max-age=0, must-revalidate',
          })
          .send(html);
      } catch {
        res.sendFile(distIndexPath);
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Study Shelf AI server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Study Shelf AI server:', err);
  process.exit(1);
});
