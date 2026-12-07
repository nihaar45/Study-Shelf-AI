# Study Shelf AI — Firestore Security Specification (Phase 0)

## 1. Data Invariants
1. **Owner-Isolated PII**: `/users/{userId}` contains `email` and profile details. Only the verified owner (`request.auth.uid == userId && request.auth.token.email_verified == true`) may read, create, or update their own profile. Blanket `isSignedIn()` reads are forbidden.
2. **Master Gate on Subcollections**: Every `/users/{userId}/documents/{documentId}` record requires an existing `/users/{userId}` parent profile, and every `/users/{userId}/documents/{documentId}/messages/{messageId}` record requires the parent `StudyDocument` to exist and belong to `request.auth.uid`.
3. **Quiz Relational Integrity**: Every `/users/{userId}/quizAttempts/{attemptId}` record requires the referenced `documentId` to exist inside `/users/{userId}/documents/{documentId}` at creation time.
4. **Strict Keys & No Ghost Fields**: Every collection uses `keys().hasAll(...) && keys().hasOnly(...)` on `create` and `affectedKeys().hasOnly(...)` inside action-based `update` rules.
5. **Bounded Strings, Integers & Arrays**: All IDs match `^[a-zA-Z0-9_\\-]+$` (`1..128` chars), `extractedText` is capped at `500000` chars to remain safely under Firestore's 1 MiB document cap, and all lists (`weakTopics`, `questions`, `selectedAnswers`) are bounded to `<= 15` entries with element type verification.
6. **Temporal Integrity & Immutability**: All `createdAt` / `updatedAt` timestamps must equal `request.time`. Chat messages and quiz attempts are immutable once created (`allow update: if false`). Study documents allow controlled metadata moves (`classId`, `subjectId`, `chapterId`, `subject`, `chapterLabel`, `title`, `updatedAt`) and note/link edits without mutating `id`, `userId`, `materialType`, `fileName`, `createdAt`, or PDF `extractedText`.

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Unauthenticated Write**: Create `/users/u1` with `request.auth == null` -> `PERMISSION_DENIED`.
2. **Unverified Email Write**: Create `/users/u1` with `email_verified: false` -> `PERMISSION_DENIED`.
3. **Cross-User Profile Spoof**: User `u2` creates or reads `/users/u1` -> `PERMISSION_DENIED`.
4. **Path/ID Poisoning**: Create document with path ID `../bad$id` or 200-char string -> `PERMISSION_DENIED`.
5. **Shadow/Ghost Field Injection**: Create `UserProfile` or `StudyDocument` with extra `isAdmin: true` or `role: "admin"` field -> `PERMISSION_DENIED`.
6. **Forged Client Timestamp**: Create `StudyDocument` with `createdAt` set to a client-supplied past timestamp instead of `request.time` -> `PERMISSION_DENIED`.
7. **Immortal Field Mutation**: Update `/users/u1` attempting to mutate `uid`, `email`, or `createdAt` -> `PERMISSION_DENIED`.
8. **Orphaned Document**: Create `/users/u1/documents/d1` when `/users/u1` does not exist -> `PERMISSION_DENIED`.
9. **Orphaned Quiz Attempt**: Create `/users/u1/quizAttempts/a1` referencing non-existent `documentId: "missing-doc"` -> `PERMISSION_DENIED`.
10. **Denial-of-Wallet Oversized Text**: Create `StudyDocument` with `extractedText.size() > 500000` or `fileSizeBytes > 10485760` -> `PERMISSION_DENIED`.
11. **Array Type/Count Poisoning**: Create `QuizAttempt` with `weakTopics: [123]` (non-string) or `questions.size() == 20` (>15) -> `PERMISSION_DENIED`.
12. **Role/Content Escalation on Messages**: Create `DocumentMessage` with `role: "system"` (outside `['user', 'assistant']`) or mismatched `userId` -> `PERMISSION_DENIED`.
13. **ExamPlan Bounds & Immutable Owner/Timestamps**: Create or update `/users/u1/examPlans/ep1` with invalid `examDate` format, out-of-range `dailyMinutes`, shadow field, or mutated `userId`/`createdAt` -> `PERMISSION_DENIED`.
14. **Study Material Folder Hierarchy & Link Protocol Guard**: Create `/users/u1/studySubjects/s1` or `/users/u1/studyChapters/c1` referencing missing parent folders, mutate `materialType` on `/users/u1/documents/d1`, or store a non-`http(s)://` `linkUrl` (e.g. `javascript:`) -> `PERMISSION_DENIED`.
15. **Chapter Notes Owner, Parent Document Gate & Bounds**: Create `/users/u1/chapterNotes/n1` referencing a missing `documentId`, exceeding `content` (`100000`) or `title` (`160`) bounds, or update attempting to mutate `id`, `userId`, `documentId`, or `createdAt` -> `PERMISSION_DENIED`.
