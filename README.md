# Study Shelf AI

**Live App:** [https://study-shelf-ai.ai.studio/](https://study-shelf-ai.ai.studio/)

Study Shelf AI is a full-stack student study workspace and installable Progressive Web App (PWA) designed to turn course PDFs, notes, and reference links into structured exam preparation. Students organize materials by class, subject, and chapter, run source-grounded AI Q&A with verified page citations, generate revision notes, quizzes, flashcards, and mind maps, discover educational videos and articles, build adaptive exam plans, and practice with custom sample papers—complete with printable PDF export and AI feedback on handwritten answer sheets. All AI requests run strictly on the Express backend using Google Gemini behind Firebase Authentication and owner-only Cloud Firestore security rules.

---

## Main Features

- **Organized Study Materials**:
  - Group materials into **Class → Subject → Chapter** folders (plus an **Unorganized** bucket), search across titles and extracted text, filter by folder or type, and move or safely delete folders without losing contained files.
  - Supports **Chapter PDFs** (text-based PDFs up to **10 MB** with `%PDF-` header validation and server-side extraction via `unpdf`), **Written Notes**, and **Reference Links** (`http://` / `https://` validation).
  - Computes optional client-side **SHA-256 content hashes** to detect duplicate uploads before adding them and shows non-destructive duplicate review cards in the library, with consistent `subject · folder · filename` labels across pickers.
- **AI PDF Assistance**:
  - Per-chapter Q&A threads saved in Cloud Firestore. Answers stay grounded in extracted PDF pages with server-verified clickable page citations and explicit out-of-scope notices when a topic is absent from the source document.
- **Chapter Notes**:
  - Drafts structured notes in four formats (**Quick Revision**, **Detailed Notes**, **Key Terms**, **Exam Prep**) with clickable source-page verification, Markdown editing, Firestore persistence, optional saving back into library folders, and **PDF** export via `jsPDF`.
- **Video & Lecture Discovery**:
  - Searches for relevant lectures, walkthroughs, tutorials, and reading articles (optionally scoped to an uploaded chapter) using Gemini Google Search grounding, with a live web-search fallback querying **YouTube**, **Wikipedia**, and **OpenAlex**.
- **Quizzes**:
  - Generates four-option MCQs at **Easy**, **Medium**, or **Hard** difficulty (**3, 5, 8, 10, or 12** preset counts; **1–15** validated range) with topic focus, server-side grading (`/api/quizzes/grade`), explanations, saved attempt history, and one-click focused retry quizzes or flashcards for missed concepts.
- **Flashcards**:
  - Generates **8, 12, or 16** term-and-definition cards per source with card flipping, shuffling, mastery filters (**Mastered**, **Needs review**, **Unreviewed**), and persistent Cloud Firestore updates.
- **Mind Maps**:
  - Builds **Overview** or **Detailed** hierarchical concept trees with node search, expand/collapse controls, canvas zoom/fit controls, and export to **SVG**, **PNG**, or **Markdown**.
- **Exam Planning**:
  - Supports optional **Upload syllabus** and **Upload exam date sheet** extraction (**PDF** up to 10 MB, **PNG/JPG/WebP** up to 8 MB, **TXT/MD** up to 1 MB) as well as manual entry without uploads.
  - Presents extracted subjects, topics, and exam dates in an editable review screen that flags unclear items before building a daily schedule with topic study, revision, practice, and catch-up buffer blocks tailored to chosen study days and daily time budgets. Sessions can be completed, added, edited, deleted, or regenerated.
- **Sample Paper Generation**:
  - Supports preset mark targets (**30, 40, 60, 80, or 100 Marks**), custom per-section counts (**MCQs**, **Fill in the Blanks**, **Very Short Answer**, **Long Answer**, **Case Study**, **Unseen Passage**, **Picture Composition**), and optional **Upload blueprint** extraction with an editable review screen and mark-sum validation.
  - Infers explicit preferences from prompts and blueprints, offers an **Edit paper options** drawer (diagrams/graphs, question mix, application/case studies), asks 0–4 optional setup questions for missing preferences, checks for dangling visual references, and exports measured A4 exam PDFs (with optional Answer Keys) via `jsPDF`.
  - Picture Composition scenes generate school-appropriate, text-free vector SVG illustrations persisted on the server so reopened papers retain their artwork and rasterize cleanly for PDF export.
- **AI Feedback on Handwritten Answers**:
  - **Check Answers** accepts **1–8** handwritten answer sheet photos (**JPG, PNG, or WebP**, max **8 MB** per photo), transcribes them into an editable review table, and grades them against the paper's marking guide while assigning 0 marks to entries marked unreadable without guessing.
- **Authentication, Progress & Background Jobs**:
  - Supports **Google Sign-In** and **Email/Password** authentication with email verification, light/dark themes, a **Learning Progress** analytics view, an isolated **Generation Center** with bounded exponential-backoff retries and idempotency keys, and an installable PWA shell (`public/offline.html` offline fallback).

---

## AI Tools, Models, Frameworks & Services

### AI SDK & Models (`server/gemini.ts`)

All generative AI requests execute **strictly on the Express backend** using the official `@google/genai` SDK (`^2.4.0`) behind Firebase ID token verification (`requireAuth`). No Gemini API keys or AI SDK calls are exposed to the browser bundle.

- **Primary Model**: `gemini-4-hydrogen` (configured with `ThinkingLevel.LOW`)
- **Fallback Model**: `gemini-3.1-flash-lite` (used automatically during primary model quota, overload, or timeout cooldowns)
- **Web Grounding & Search**: Gemini Google Search grounding (`tools: [{ googleSearch: {} }]`) with fallback to Gemini query planning plus live lookups across **YouTube**, **Wikipedia**, and **OpenAlex** (`server/webSearch.ts`).
- **Backend Reliability**: Request errors are classified (`rate_limit`, `service_unavailable`, `timeout`, `quota_exhausted`, `config_auth`, `bad_request`) with bounded exponential backoff, jitter, `Retry-After` support, and request deduplication via `X-Idempotency-Key` (`server/aiRetryPolicy.ts`).

### Frameworks, Libraries & Services (`package.json`)

- **Frontend**: `react` (`^19.0.1`), `react-dom` (`^19.0.1`), `typescript` (`^7.0.2`), `vite` (`^8.3.0`), `@vitejs/plugin-react` (`^6.1.1`), `tailwindcss` (`^4.3.3`), `@tailwindcss/vite` (`^4.3.3`), `autoprefixer` (`^10.4.21`), `lucide-react` (`^0.546.0`), `motion` (`^12.23.24`), `jspdf` (`^4.2.1`), `vite-plugin-pwa` (`^2.0.0`)
- **Backend**: Node.js, `express` (`^4.21.2`), `tsx` (`^4.21.0`), `dotenv` (`^17.2.3`), `multer` (`^2.5.0`), `unpdf` (`^2.2.1`), `@google/genai` (`^2.4.0`), `esbuild` (`^0.25.0`)
- **Database & Auth**: `firebase` (`^13.4.0`) — Firebase Authentication and Cloud Firestore (`firebase-blueprint.json`, `firestore.rules`)
- **Testing & Linting**: Node test runner via `tsx --test`, TypeScript (`tsc --noEmit`), `eslint` (`^10.15.0`) with `@firebase/eslint-plugin-security-rules` (`^0.0.2`)

---

## Requirements & Setup Instructions

### Prerequisites

- **Node.js 22+** and **npm** (or **Bun**; `bun.lock` is included in the repository)
- A **Google Gemini API key** (`GEMINI_API_KEY`)
- A **Firebase project** with **Authentication** and **Cloud Firestore** enabled

### 1. Clone & Install Dependencies

```bash
git clone <YOUR_REPOSITORY_URL>
cd <YOUR_REPOSITORY_DIR>
npm install
```

### 2. Configure Environment Variables

Copy `.env.example` to `.env`:

**macOS / Linux:**

```bash
cp .env.example .env
```

**Windows PowerShell:**

```powershell
Copy-Item .env.example .env
```

Edit `.env` using placeholders below (never commit real secrets or API keys):

| Variable | Required | Description |
| --- | --- | --- |
| `GEMINI_API_KEY` | Yes | Server-side Google Gemini API key read in `server/gemini.ts`. Replace `"MY_GEMINI_API_KEY"` with your key. |
| `APP_URL` | Optional | Canonical public `https://` origin of your deployed app (e.g., `https://your-domain.example`) used for `<link rel="canonical">`, Open Graph URLs, `/sitemap.xml`, and `/robots.txt`. Placeholder or temporary preview hosts are ignored. |
| `SESSION_SECRET` | Optional | Optional HMAC-SHA256 signing secret (16+ characters) for `server/auth.ts`; if omitted, an ephemeral random secret is generated on startup. |
| `NODE_ENV` | Production | Set to `production` when running `npm start` so `server.ts` serves static assets from `dist/`. |
| `DISABLE_HMR` | Optional | Set to `true` to disable Vite HMR and file watching in development. |

### 3. Configure Firebase (`firebase-applet-config.json` & Security Rules)

`src/firebase/config.ts` imports Firebase client settings from `firebase-applet-config.json` at the project root, and `server/auth.ts` reads `projectId` from that same file to verify RS256 Firebase ID tokens.

Create or update `firebase-applet-config.json` with your Firebase project values (using placeholders below—never commit private credentials or passwords):

```json
{
  "projectId": "YOUR_FIREBASE_PROJECT_ID",
  "appId": "YOUR_FIREBASE_APP_ID",
  "apiKey": "YOUR_FIREBASE_WEB_API_KEY",
  "authDomain": "YOUR_FIREBASE_PROJECT_ID.firebaseapp.com",
  "firestoreDatabaseId": "YOUR_FIRESTORE_DATABASE_ID",
  "storageBucket": "YOUR_FIREBASE_PROJECT_ID.firebasestorage.app",
  "messagingSenderId": "YOUR_MESSAGING_SENDER_ID",
  "measurementId": "",
  "oAuthClientId": "YOUR_GOOGLE_OAUTH_CLIENT_ID",
  "recaptchaSiteKey": ""
}
```

Then configure your Firebase Console:

1. **Authentication Providers**:
   - Enable **Google** under **Firebase Console → Authentication → Sign-in method** for Google Sign-In.
   - Enable **Email/Password** under **Firebase Console → Authentication → Sign-in method** if students sign up with email and verification links.
2. **Cloud Firestore & Rules**:
   - Ensure a Firestore database matching `firestoreDatabaseId` exists in your Firebase project (or update `firestoreDatabaseId` to `"(default)"` if using the default database).
   - Deploy `firestore.rules` to your Firestore database. The rules restrict every subcollection under `/users/{userId}/...` to the authenticated owner with a verified email (`request.auth.uid == userId && request.auth.token.email_verified == true`), matching the schemas documented in `firebase-blueprint.json`.

### 4. Run, Test & Build Commands (`package.json`)

Start the development server (Express backend + Vite middleware on `http://localhost:3000`):

```bash
npm run dev
```

Build and start in production mode (`0.0.0.0:3000`):

```bash
npm run build
```

**macOS / Linux:**

```bash
NODE_ENV=production npm start
```

**Windows PowerShell:**

```powershell
$env:NODE_ENV="production"
npm start
```

#### All Available Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Starts `tsx server.ts` on port `3000` with Express API routes and Vite dev middleware |
| `npm run build` | Builds the Vite frontend into `dist/` and copies `src/assets` into `dist/src/assets` |
| `npm start` | Runs `node server.ts` (use with `NODE_ENV=production` after `npm run build` to serve `dist/`) |
| `npm run lint` | Runs TypeScript type checking (`tsc --noEmit`) |
| `npm run lint:rules` | Lints `firestore.rules` with ESLint and `@firebase/eslint-plugin-security-rules` |
| `npm test` | Runs all 18 `tsx --test` unit and Firestore security-rule test suites |
| `npm run preview` | Starts `vite preview` for static frontend inspection only (does not serve `/api/*` backend routes) |
| `npm run clean` | Removes `dist`, `dev-dist`, and `server.js` |

---

## Privacy & Uploaded Answer Sheets

- **In-Memory Photo Handling**: Handwritten answer sheet photos (1–8 JPG, PNG, or WebP images, up to 8 MB each) are parsed by `multer` into **server request memory only** during `POST /api/ai/sample-paper/transcribe`. Raw answer-sheet image files are **never written to server disk and never stored in Cloud Firestore**.
- **AI Processing & Saved Records**: Only the uploaded image bytes, paper title, subject, and marking guide for that request are forwarded to Google Gemini on the backend to produce a transcription. Students review and edit the transcribed answers before requesting rubric grading (`POST /api/ai/sample-paper/mark`), and only the structured grading attempt and feedback text are stored under the student's private owner-only Firestore path.
- **Other Uploads & Generated Artwork**: Chapter PDFs and optional syllabus, date-sheet, or blueprint uploads are similarly parsed in memory without retaining raw uploads on disk or in Firestore. Picture-composition vector SVG illustrations generated for sample papers are sanitized (scripts and text elements stripped) and saved on the app server (served via `/api/media/composition/:imageId`) so reopened papers keep their illustrations.
