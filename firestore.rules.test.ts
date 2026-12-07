import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  BLUEPRINT_LIMITS,
  isValidFirestoreId,
  prepareDocumentMessagePayload,
  prepareChapterNotePayload,
  prepareExamPlanPayload,
  prepareFlashcardDeckPayload,
  prepareMindMapPayload,
  prepareQuizAttemptPayload,
  prepareReferenceLinkPayload,
  prepareSamplePaperAttemptPayload,
  prepareSamplePaperPayload,
  prepareSamplePaperPreferencesPayload,
  prepareStudyChapterPayload,
  prepareStudyClassPayload,
  prepareStudyDocumentPayload,
  prepareStudySubjectPayload,
  prepareWrittenNotePayload,
} from './src/firebase/validation';

const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
const draftRulesPath = path.resolve(process.cwd(), 'DRAFT_firestore.rules');
const activeRules = fs.existsSync(rulesPath)
  ? fs.readFileSync(rulesPath, 'utf8')
  : fs.readFileSync(draftRulesPath, 'utf8');

test('Dirty Dozen #1-3: rules mandate verified owner auth and deny blanket reads', () => {
  assert.match(activeRules, /match \/\{document=\*\*\} \{\s*allow read, write: if false;/);
  assert.match(activeRules, /request\.auth\.token\.email_verified == true/);
  assert.doesNotMatch(activeRules, /allow (read|list): if isSignedIn\(\);/);
});

test('Dirty Dozen #4: path ID poisoning is rejected in both client validator and rules', () => {
  assert.equal(isValidFirestoreId('../bad$id'), false);
  assert.equal(isValidFirestoreId('a'.repeat(BLUEPRINT_LIMITS.idMax + 1)), false);
  assert.equal(isValidFirestoreId('doc-123_abc'), true);
  assert.match(activeRules, /isValidId\(/);
});

test('Dirty Dozen #5-7: rules enforce strict keys, temporal integrity, and immutable fields', () => {
  assert.match(activeRules, /keys\(\)\.hasAll\(/);
  assert.match(activeRules, /keys\(\)\.hasOnly\(/);
  assert.match(activeRules, /affectedKeys\(\)\.hasOnly\(/);
  assert.match(activeRules, /incoming\(\)\.createdAt == request\.time/);
  assert.match(activeRules, /incoming\(\)\.updatedAt == request\.time/);
  assert.match(activeRules, /incoming\(\)\.uid == existing\(\)\.uid/);
});

test('Dirty Dozen #8-9: subcollections and quiz attempts enforce Master Gate parent existence checks', () => {
  assert.match(activeRules, /exists\(\/databases\/\$\(database\)\/documents\/users\/\$\(userId\)\)/);
  assert.match(
    activeRules,
    /get\(\/databases\/\$\(database\)\/documents\/users\/\$\(userId\)\/documents\/\$\(documentId\)\)\.data\.userId == request\.auth\.uid/,
  );
  assert.match(
    activeRules,
    /exists\(\/databases\/\$\(database\)\/documents\/users\/\$\(userId\)\/documents\/\$\(incoming\(\)\.documentId\)\)/,
  );
});

test('Dirty Dozen #10: oversized PDF text is bounded safely below Firestore 1 MiB limit', () => {
  const hugeText = 'x'.repeat(BLUEPRINT_LIMITS.extractedTextMax + 5000);
  const sanitized = prepareStudyDocumentPayload({
    id: 'doc-bounded-1',
    userId: 'usr-1',
    chapterLabel: 'Chapter 1',
    title: 'Large Textbook Chapter',
    fileName: 'chapter1.pdf',
    subject: 'Biology',
    fileSizeBytes: 1024,
    pageCount: 10,
    extractedText: hugeText,
    excerpt: 'Preview',
  });
  assert.equal(sanitized.extractedText.length, BLUEPRINT_LIMITS.extractedTextMax);

  assert.throws(() =>
    prepareStudyDocumentPayload({
      id: 'doc-over-size',
      userId: 'usr-1',
      chapterLabel: 'Chapter 1',
      title: 'Too Big',
      fileName: 'big.pdf',
      subject: 'Biology',
      fileSizeBytes: BLUEPRINT_LIMITS.maxFileSizeBytes + 1,
      pageCount: 10,
      extractedText: 'valid text',
      excerpt: 'Preview',
    }),
  );
});

test('Dirty Dozen #11-12: invalid quiz counts and invalid message roles are rejected', () => {
  assert.throws(() =>
    prepareQuizAttemptPayload({
      id: 'att-1',
      userId: 'usr-1',
      documentId: 'doc-1',
      documentTitle: 'Bio',
      subject: 'Biology',
      totalQuestions: 20,
      correctAnswers: 10,
      scorePercent: 50,
      weakTopics: [],
      questions: [],
      selectedAnswers: [],
    }),
  );

  assert.throws(() =>
    prepareDocumentMessagePayload({
      id: 'msg-1',
      documentId: 'doc-1',
      userId: 'usr-1',
      role: 'system' as 'user',
      content: 'Injected prompt',
      grounded: false,
    }),
  );
});

test('Dirty Dozen #13: samplePapers enforce owner/type rules, reject empty papers, and allow custom sections + unseenPassages + pictureCompositions', () => {
  assert.match(activeRules, /match \/samplePapers\/\{paperId\}/);
  assert.match(activeRules, /isValidSamplePaper\(incoming\(\), userId, paperId\)/);
  assert.match(activeRules, /affectedKeys\(\)\.hasOnly\(\['pictureCompositions'\]\)/);
  assert.match(activeRules, /unseenPassages/);
  assert.match(activeRules, /pictureCompositions/);

  assert.throws(() =>
    prepareSamplePaperPayload({
      id: 'sp-1',
      userId: 'usr-1',
      title: 'Incomplete Paper',
      subject: 'Economics',
      totalMarks: 40,
      durationMinutes: 75,
      chapterIds: ['doc-1'],
      chapterTitles: ['Chapter 1'],
      generalInstructions: ['Answer all questions.'],
      mcqs: [],
      fillInTheBlanks: [],
      veryShortQuestions: [],
      longQuestions: [],
      caseStudies: [],
    }),
  );

  const customEnglishPaper = prepareSamplePaperPayload({
    id: 'sp-english-1',
    userId: 'usr-1',
    title: 'English Custom Test Paper',
    subject: 'English',
    description: 'Include 1 unseen passage and 1 picture composition',
    totalMarks: 12,
    durationMinutes: 30,
    chapterIds: [],
    chapterTitles: ['Custom Brief: English'],
    generalInstructions: ['Attempt all sections.'],
    mcqs: [
      {
        id: 'm1',
        question: 'Identify the noun.',
        options: ['Run', 'Happiness', 'Quickly', 'Bright'],
        correctAnswer: 'Happiness',
        marks: 1,
        chapter: 'Grammar',
      },
    ],
    fillInTheBlanks: [
      {
        id: 'f1',
        question: 'She ________ to school every day.',
        answer: 'walks',
        marks: 1,
        chapter: 'Grammar',
      },
    ],
    veryShortQuestions: [],
    longQuestions: [],
    caseStudies: [],
    unseenPassages: [
      {
        id: 'up-1',
        title: 'The Dawn Chorus',
        passage: 'Every morning at five o’clock, birds gather in the cedar grove...',
        totalMarks: 5,
        subQuestions: [
          { id: 'sq-1', question: 'When do birds gather?', answer: 'At 5 AM.', marks: 1 },
          { id: 'sq-2', question: 'Where do they gather?', answer: 'In the cedar grove.', marks: 1 },
          { id: 'sq-3', question: 'Pick a synonym for gather.', answer: 'Assemble.', marks: 1 },
          { id: 'sq-4', question: 'Explain the mood.', answer: 'Peaceful and lively.', marks: 2 },
        ],
      },
    ],
    pictureCompositions: [
      {
        id: 'pc-1',
        title: 'Morning Market Scene',
        prompt: 'Write 100-120 words describing this market scene.',
        wordLimit: '100-120 words',
        imageUrl: 'https://upload.wikimedia.org/wikipedia/commons/example.jpg',
        imageAlt: 'Colorful fruit stalls at a morning market',
        imageCredit: 'Wikimedia Commons · CC BY-SA 4.0',
        guidingPoints: ['Describe vendors and buyers', 'Mention colors and atmosphere'],
        sampleResponse: 'At sunrise, the street market comes alive...',
        marks: 5,
      },
    ],
  });

  assert.equal(customEnglishPaper.unseenPassages?.length, 1);
  assert.equal(customEnglishPaper.pictureCompositions?.length, 1);
  assert.equal(customEnglishPaper.veryShortQuestions.length, 0);

  const titleOnlyPaperWithoutDescription = prepareSamplePaperPayload({
    id: 'sp-title-only-1',
    userId: 'usr-1',
    title: 'Class 8 English Grammar',
    subject: 'English',
    totalMarks: 5,
    durationMinutes: 30,
    chapterIds: [],
    chapterTitles: [],
    generalInstructions: ['Attempt all sections.'],
    mcqs: [
      {
        id: 'm1',
        question: 'Choose the correct article.',
        options: ['a', 'an', 'the', 'none'],
        correctAnswer: 'an',
        marks: 1,
        chapter: 'Grammar',
      },
    ],
    fillInTheBlanks: [],
    veryShortQuestions: [],
    longQuestions: [],
    caseStudies: [],
  });

  assert.equal(titleOnlyPaperWithoutDescription.description, undefined);
  assert.deepEqual(titleOnlyPaperWithoutDescription.chapterTitles, ['Topic: English']);
});

test('Dirty Dozen #14: flashcardDecks enforce verified owner, update allowlist, and non-empty bounded cards', () => {
  assert.match(activeRules, /match \/flashcardDecks\/\{deckId\}/);
  assert.match(activeRules, /isValidFlashcardDeck\(incoming\(\), userId, deckId\)/);
  assert.match(activeRules, /affectedKeys\(\)\.hasOnly\(\['cards', 'updatedAt'\]\)/);

  assert.throws(() =>
    prepareFlashcardDeckPayload({
      id: 'fc-1',
      userId: 'usr-1',
      documentId: 'doc-1',
      documentTitle: 'Economics',
      subject: 'Economics',
      cards: [],
    }),
  );
});

test('Dirty Dozen #15: quizAttempts and samplePapers enforce easy/medium/hard difficulty allowlist', () => {
  assert.match(activeRules, /data\.difficulty in \['easy', 'medium', 'hard'\]/);

  const validAttempt = prepareQuizAttemptPayload({
    id: 'att-diff-1',
    userId: 'usr-1',
    documentId: 'doc-1',
    documentTitle: 'Bio',
    subject: 'Biology',
    totalQuestions: 1,
    correctAnswers: 1,
    scorePercent: 100,
    weakTopics: [],
    questions: [
      {
        id: 'q1',
        prompt: 'Where does glycolysis occur?',
        options: ['A', 'B', 'C', 'D'],
        correctIndex: 1,
        topic: 'Glycolysis',
        explanation: 'Cytosol.',
      },
    ],
    selectedAnswers: [1],
    difficulty: 'hard',
  });
  assert.equal(validAttempt.difficulty, 'hard');
});

test('Dirty Dozen #16: mindMaps enforce verified owner, detailLevel allowlist, and non-empty bounded branches', () => {
  assert.match(activeRules, /match \/mindMaps\/\{mindMapId\}/);
  assert.match(activeRules, /isValidMindMap\(incoming\(\), userId, mindMapId\)/);
  assert.match(activeRules, /data\.detailLevel in \['overview', 'detailed'\]/);

  assert.throws(() =>
    prepareMindMapPayload({
      id: 'mm-empty',
      userId: 'usr-1',
      documentId: 'doc-1',
      documentTitle: 'Economics',
      subject: 'Economics',
      rootTitle: 'Monetary Policy',
      rootSummary: 'Overview',
      detailLevel: 'overview',
      branches: [],
    }),
  );

  const valid = prepareMindMapPayload({
    id: 'mm-valid-1',
    userId: 'usr-1',
    documentId: 'doc-1',
    documentTitle: 'Economics',
    subject: 'Economics',
    rootTitle: 'Monetary Policy',
    rootSummary: 'Central bank liquidity tools and inflation dynamics.',
    detailLevel: 'detailed',
    branches: [
      {
        id: 'b-1',
        label: 'Central Bank Toolkit',
        summary: 'Primary policy levers.',
        subtopics: [
          {
            id: 's-1',
            label: 'Open Market Operations',
            summary: 'Buying and selling government bonds.',
          },
        ],
      },
    ],
  });
  assert.equal(valid.detailLevel, 'detailed');
  assert.equal(valid.branches.length, 1);
});

test('Dirty Dozen #17: allow get rules safely handle non-existent docs (resource == null) for initial account creation', () => {
  const getRules = activeRules
    .split('\n')
    .filter((line) => line.includes('allow get:'));
  assert.ok(getRules.length >= 1);
  assert.match(
    activeRules,
    /allow get: if isVerifiedUser\(\) && isOwner\(userId\) && isValidId\(userId\) && \(resource == null \|\| existing\(\)\.uid == request\.auth\.uid\);/,
  );
  assert.doesNotMatch(
    activeRules,
    /allow get:[^\n;]*&& existing\(\)\.(uid|userId)/,
  );
});

test('Dirty Dozen #18: document messages allow bounded verified page citations', () => {
  assert.match(activeRules, /data\.citations is list/);
  assert.match(activeRules, /data\.citations\.size\(\) <= 5/);

  const valid = prepareDocumentMessagePayload({
    id: 'msg-cited-1',
    documentId: 'doc-1',
    userId: 'usr-1',
    role: 'assistant',
    content: 'ATP synthase uses the proton gradient.',
    grounded: true,
    citations: [
      { page: 2, excerpt: 'Protons flow back through ATP synthase to produce ATP.' },
    ],
  });

  assert.equal(valid.citations?.length, 1);
  assert.equal(valid.citations?.[0]?.page, 2);
});

test('Dirty Dozen #19: examPlans enforce verified owner, update allowlist, date regex, and daily minutes bounds', () => {
  assert.match(activeRules, /match \/examPlans\/\{planId\}/);
  assert.match(activeRules, /isValidExamPlan\(incoming\(\), userId, planId\)/);
  assert.match(activeRules, /data\.dailyMinutes >= 15 && data\.dailyMinutes <= 360/);

  assert.throws(() =>
    prepareExamPlanPayload({
      id: 'ep-bad-date',
      userId: 'usr-1',
      title: 'Bio Midterm',
      course: 'Biology',
      documentIds: ['doc-1'],
      examDate: '12/05/2026',
      studyDays: [1, 3, 5],
      dailyMinutes: 45,
      priorityTopics: [],
      sessions: [],
    }),
  );

  assert.throws(() =>
    prepareExamPlanPayload({
      id: 'ep-bad-mins',
      userId: 'usr-1',
      title: 'Bio Midterm',
      course: 'Biology',
      documentIds: ['doc-1'],
      examDate: '2026-12-05',
      studyDays: [1, 3, 5],
      dailyMinutes: 5,
      priorityTopics: [],
      sessions: [],
    }),
  );

  const valid = prepareExamPlanPayload({
    id: 'ep-valid-1',
    userId: 'usr-1',
    title: 'Biology Midterm Plan',
    course: 'Biology',
    documentIds: ['doc-1'],
    examDate: '2026-12-05',
    studyDays: [1, 3, 5],
    dailyMinutes: 60,
    priorityTopics: ['Enzyme Regulation'],
    sessions: [
      {
        id: 'sess-1',
        date: '2026-11-27',
        documentId: 'doc-1',
        documentTitle: 'Cellular Respiration',
        subject: 'Biology',
        topic: 'Enzyme Regulation',
        activityType: 'weak-topic-review',
        activityLabel: 'Weak Topic Review',
        reason: 'Missed in quiz.',
        estimatedMinutes: 25,
        priority: 'high',
        completed: false,
      },
    ],
  });

  assert.equal(valid.examDate, '2026-12-05');
  assert.equal(valid.dailyMinutes, 60);
  assert.equal(valid.sessions.length, 1);
});

test('Dirty Dozen #20: studyClasses, studySubjects, studyChapters enforce verified owner, hierarchy links, and safe updates', () => {
  assert.match(activeRules, /match \/studyClasses\/\{classId\}/);
  assert.match(activeRules, /match \/studySubjects\/\{subjectId\}/);
  assert.match(activeRules, /match \/studyChapters\/\{chapterId\}/);
  assert.match(activeRules, /isValidStudyClass\(incoming\(\), userId, classId\)/);
  assert.match(activeRules, /isValidStudySubject\(incoming\(\), userId, subjectId\)/);
  assert.match(activeRules, /isValidStudyChapter\(incoming\(\), userId, chapterId\)/);

  assert.throws(() =>
    prepareStudyClassPayload({
      id: 'cls-1',
      userId: 'usr-1',
      name: '   ',
    }),
  );

  assert.throws(() =>
    prepareStudySubjectPayload({
      id: 'sub-1',
      userId: 'usr-1',
      classId: '../bad',
      name: 'SST',
    }),
  );

  assert.throws(() =>
    prepareStudyChapterPayload({
      id: 'ch-1',
      userId: 'usr-1',
      classId: 'cls-1',
      subjectId: 'sub-1',
      name: '',
    }),
  );

  const validClass = prepareStudyClassPayload({
    id: 'cls-8',
    userId: 'usr-1',
    name: 'Class 8',
    academicYear: '2026-27',
  });
  const validSubject = prepareStudySubjectPayload({
    id: 'sub-sst',
    userId: 'usr-1',
    classId: validClass.id,
    name: 'SST',
  });
  const validChapter = prepareStudyChapterPayload({
    id: 'ch-8',
    userId: 'usr-1',
    classId: validClass.id,
    subjectId: validSubject.id,
    name: 'Chapter 8',
  });
  assert.equal(validClass.name, 'Class 8');
  assert.equal(validSubject.classId, 'cls-8');
  assert.equal(validChapter.subjectId, 'sub-sst');
});

test('Dirty Dozen #21: documents allow controlled moves, written notes, and strict http(s) reference links', () => {
  assert.match(activeRules, /data\.materialType in \['pdf', 'note', 'link'\]/);
  assert.match(activeRules, /data\.linkUrl\.matches\('\^https\?:\/\/\.\*'\)/);
  assert.match(activeRules, /'classId', 'subjectId', 'chapterId'/);

  assert.throws(() =>
    prepareReferenceLinkPayload({
      id: 'link-xss',
      userId: 'usr-1',
      title: 'Unsafe JS Link',
      linkUrl: 'javascript:alert(1)',
    }),
  );

  assert.throws(() =>
    prepareWrittenNotePayload({
      id: 'note-partial-folder',
      userId: 'usr-1',
      title: 'Orphaned Folder Ref',
      text: 'Some notes',
      classId: 'cls-8',
    }),
  );

  const validNote = prepareWrittenNotePayload({
    id: 'note-1',
    userId: 'usr-1',
    title: 'Civics Key Terms',
    text: 'Federalism divides authority across central and regional governments.',
    subject: 'SST',
    chapterLabel: 'Chapter 8',
    classId: 'cls-8',
    subjectId: 'sub-sst',
    chapterId: 'ch-8',
  });
  assert.equal(validNote.materialType, 'note');
  assert.equal(validNote.chapterId, 'ch-8');

  const validLink = prepareReferenceLinkPayload({
    id: 'link-1',
    userId: 'usr-1',
    title: 'NCERT Archive',
    linkUrl: 'https://ncert.nic.in/textbook.php',
    description: 'Official chapter reference site.',
    subject: 'SST',
    chapterLabel: 'Chapter 8',
    classId: 'cls-8',
    subjectId: 'sub-sst',
    chapterId: 'ch-8',
  });
  assert.equal(validLink.materialType, 'link');
  assert.equal(validLink.linkUrl, 'https://ncert.nic.in/textbook.php');
});

test('Dirty Dozen #22: chapterNotes enforce verified owner, parent document gate, bounds, and immutable documentId', () => {
  assert.match(activeRules, /match \/chapterNotes\/\{noteId\}/);
  assert.match(activeRules, /isValidChapterNote\(incoming\(\), userId, noteId\)/);
  assert.match(activeRules, /exists\(\/databases\/\$\(database\)\/documents\/users\/\$\(userId\)\/documents\/\$\(incoming\(\)\.documentId\)\)/);
  assert.match(activeRules, /incoming\(\)\.documentId == existing\(\)\.documentId/);

  assert.throws(() =>
    prepareChapterNotePayload({
      id: 'cn-1',
      userId: 'usr-1',
      documentId: 'doc-1',
      documentTitle: 'Bio PDF',
      subject: 'Biology',
      chapterLabel: 'Chapter 4',
      title: '   ',
      content: 'Some content',
    }),
  );

  assert.throws(() =>
    prepareChapterNotePayload({
      id: 'cn-bad-folder',
      userId: 'usr-1',
      documentId: 'doc-1',
      documentTitle: 'Bio PDF',
      subject: 'Biology',
      chapterLabel: 'Chapter 4',
      title: 'Missing Subject/Chapter IDs',
      content: 'Content',
      classId: 'cls-1',
    }),
  );

  const valid = prepareChapterNotePayload({
    id: 'cn-1',
    userId: 'usr-1',
    documentId: 'doc-1',
    documentTitle: 'Cellular Respiration',
    subject: 'Biology',
    chapterLabel: 'Chapter 4',
    title: 'Glycolysis Summary',
    content: '## Key Points\n- Net 2 ATP\n- [ ] Review NADH yield',
    aiFormat: 'quick-revision',
  });

  assert.equal(valid.documentId, 'doc-1');
  assert.equal(valid.title, 'Glycolysis Summary');
  assert.equal(valid.aiFormat, 'quick-revision');
});

test('Dirty Dozen #23: samplePapers markingGuide and samplePaperAttempts enforce bounds, verified owner, and zero photo persistence', () => {
  assert.match(activeRules, /markingGuide/);
  assert.match(activeRules, /match \/samplePaperAttempts\/\{attemptId\}/);
  assert.match(activeRules, /isValidSamplePaperAttempt\(incoming\(\), userId, attemptId\)/);
  assert.doesNotMatch(activeRules, /samplePaperAttempts[^}]*photoUrls|imageBase64/);

  assert.throws(() =>
    prepareSamplePaperAttemptPayload({
      id: 'spa-bad-score',
      userId: 'usr-1',
      paperId: 'sp-1',
      paperTitle: 'Bio Paper',
      subject: 'Biology',
      earnedMarks: 50,
      totalMarks: 40,
      scorePercent: 100,
      isEstimatedAiFeedback: true,
      summaryFeedback: 'Over limit',
      weakTopics: [],
      questionResults: [
        {
          questionId: 'q1',
          displayNumber: 'Q1',
          questionPrompt: 'Explain glycolysis.',
          sectionTitle: 'Very Short',
          chapter: 'Chapter 4',
          marksEarned: 2,
          marksAvailable: 2,
          status: 'correct',
          studentAnswerText: 'Occurs in cytosol.',
          whatWasRight: ['Cytosol'],
          whatWasMissed: [],
          explanation: 'Good.',
          suggestedImprovement: 'Keep going.',
        },
      ],
      chapterIds: ['doc-1'],
    }),
  );

  const validAttempt = prepareSamplePaperAttemptPayload({
    id: 'spa-valid-1',
    userId: 'usr-1',
    paperId: 'sp-1',
    paperTitle: 'Bio Midterm',
    subject: 'Biology',
    earnedMarks: 1.5,
    totalMarks: 2,
    scorePercent: 75,
    isEstimatedAiFeedback: true,
    summaryFeedback: 'Estimated AI feedback score: 1.5 / 2 marks (75%).',
    weakTopics: ['Glycolysis'],
    questionResults: [
      {
        questionId: 'q1',
        displayNumber: 'Q1',
        questionPrompt: 'Explain glycolysis.',
        sectionTitle: 'Very Short Answer Questions',
        chapter: 'Glycolysis',
        marksEarned: 1.5,
        marksAvailable: 2,
        status: 'partial',
        studentAnswerText: 'Takes place in cytosol.',
        whatWasRight: ['Identified cytosol'],
        whatWasMissed: ['Mentioned net 2 ATP yield'],
        explanation: 'Partial credit for location.',
        suggestedImprovement: 'Include net 2 ATP yield.',
        relatedDocumentId: 'doc-1',
        relatedDocumentTitle: 'Cellular Respiration',
        pageReferences: [{ page: 1, excerpt: 'Glycolysis takes place in the cytosol.' }],
      },
    ],
    chapterIds: ['doc-1'],
  });

  assert.equal(validAttempt.paperId, 'sp-1');
  assert.equal(validAttempt.earnedMarks, 1.5);
  assert.equal(validAttempt.isEstimatedAiFeedback, true);
  assert.equal(validAttempt.questionResults[0].pageReferences?.[0]?.page, 1);
});

test('Dirty Dozen #24: examPlans support syllabus/manual plans without PDFs, catch-up sessions, and bounded subjectExams', () => {
  assert.match(activeRules, /\(data\.documentIds\.size\(\) == 0 \|\| isValidId\(data\.documentIds\[0\]\)\)/);
  assert.match(activeRules, /data\.subjectExams\.size\(\) <= 15/);
  assert.match(activeRules, /'subjectExams'/);

  const manualPlan = prepareExamPlanPayload({
    id: 'ep-syllabus-1',
    userId: 'usr-1',
    title: 'Finals Syllabus Plan',
    course: 'Science',
    documentIds: [],
    examDate: '2026-12-18',
    subjectExams: [
      { id: 'se-1', subject: 'Physics', examDate: '2026-12-12', confidence: 'high' },
      { id: 'se-2', subject: 'Chemistry', examDate: 'invalid-date', confidence: 'unclear' },
    ],
    studyDays: [1, 3, 5],
    dailyMinutes: 60,
    priorityTopics: ['Optics'],
    sessions: [
      {
        id: 's-1',
        date: '2026-12-10',
        documentId: '',
        documentTitle: 'Physics Syllabus',
        subject: 'Physics',
        topic: 'Catch-up Buffer',
        activityType: 'catch-up',
        activityLabel: 'Catch-Up & Buffer',
        reason: 'Buffer before exam',
        estimatedMinutes: 20,
        priority: 'light',
        completed: false,
      },
    ],
  });

  assert.equal(manualPlan.documentIds.length, 0);
  assert.equal(manualPlan.sessions[0].activityType, 'catch-up');
  assert.equal(manualPlan.subjectExams?.[0].examDate, '2026-12-12');
  // Unclear/invalid date is cleared instead of guessed
  assert.equal(manualPlan.subjectExams?.[1].examDate, '');
  assert.equal(manualPlan.subjectExams?.[1].confidence, 'unclear');
});

test('Dirty Dozen #25: preferences enforce verified owner, safe get, bounded enum/skipped fields, and immutable timestamps', () => {
  assert.match(activeRules, /match \/preferences\/\{prefId\}/);
  assert.match(activeRules, /isValidSamplePaperPreferences\(incoming\(\), userId, prefId\)/);
  assert.match(activeRules, /data\.questionMix in \['mixed', 'mcq-focused', 'written-focused'\]/);
  assert.match(activeRules, /data\.skippedQuestions\.size\(\) <= 4/);

  assert.throws(() =>
    prepareSamplePaperPreferencesPayload({
      id: '../bad',
      userId: 'usr-1',
      includeDiagrams: true,
    }),
  );

  const validPref = prepareSamplePaperPreferencesPayload({
    id: 'samplePaper',
    userId: 'usr-1',
    includeDiagrams: true,
    preferredDifficulty: 'medium',
    questionMix: 'mixed',
    includeCaseStudies: false,
    skippedQuestions: ['diagrams'],
  });
  assert.equal(validPref.id, 'samplePaper');
  assert.equal(validPref.includeDiagrams, true);
  assert.equal(validPref.preferredDifficulty, 'medium');
  assert.equal(validPref.includeCaseStudies, false);
});

test('Dirty Dozen #26: StudyDocument allows optional valid 64-hex contentHash and rejects invalid hashes', () => {
  assert.match(activeRules, /'contentHash'/);
  assert.match(activeRules, /\^\[a-f0-9\]\{64\}\$/);

  const validHash = 'a'.repeat(64);
  const withHash = prepareStudyDocumentPayload({
    id: 'doc-hash-1',
    userId: 'usr-1',
    chapterLabel: 'Chapter 1',
    title: 'Sample Chapter',
    fileName: 'sample.pdf',
    subject: 'Biology',
    fileSizeBytes: 2048,
    pageCount: 3,
    extractedText: 'Sample PDF text.',
    excerpt: 'Sample PDF text.',
    contentHash: validHash.toUpperCase(),
  });
  assert.equal(withHash.contentHash, validHash);

  const withoutInvalidHash = prepareStudyDocumentPayload({
    id: 'doc-hash-bad',
    userId: 'usr-1',
    chapterLabel: 'Chapter 1',
    title: 'Sample Chapter',
    fileName: 'sample.pdf',
    subject: 'Biology',
    fileSizeBytes: 2048,
    pageCount: 3,
    extractedText: 'Sample PDF text.',
    excerpt: 'Sample PDF text.',
    contentHash: 'not-a-sha256-hash',
  });
  assert.equal(withoutInvalidHash.contentHash, undefined);
});



