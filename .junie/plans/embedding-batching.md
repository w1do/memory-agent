---
sessionId: session-261014-062507-1l0k
---

# Requirements

### Overview & Goals
Сократить время индексации больших проектов (например, 20k файлов) за счёт батчинга эмбеддингов между файлами. Сейчас на каждый файл приходится отдельный HTTP-запрос к эмбеддинг-API, и при параллельной индексации (`indexConcurrency`, 20 файлов) возникает много мелких запросов, которые упираются в rate limit и таймауты.

### Scope

#### In Scope
- Двухфазная индексация: фаза 1 готовит файлы и чанки без эмбеддингов, фаза 2 эмбеддит накопленные чанки общими батчами.
- Конфигурируемые размер батча и число одновременных запросов к эмбеддингам.
- Сохранение прогресса эмбеддингов в SQLite, чтобы обрыв не терял уже подготовленные чанки.

#### Out of Scope
- Переход на Go и `worker_threads`.
- Пересчёт векторов уже проиндексированных чанков при смене модели.
- Замена SQLite-чекпоинта `last_index_path` на Redis.

### User Stories
- As a пользователь memory, I want эмбеддинги создаваться пачками между файлами, so that большой проект индексируется быстрее и без rate limit.
- As a пользователь memory, I want при обрыве эмбеддингов не терять подготовленные чанки, so that следующий `memory sync` доделает только недостающее.

### Functional Requirements
- Фаза 1: файлы читаются, чанкуются, пишутся в SQLite и Typesense; новые чанки сохраняются с `embedded = 0`; эмбеддинги не вызываются.
- Фаза 2: все чанки с `embedded = 0` эмбеддятся батчами по `embedBatchSize` (по умолчанию 96) и записываются в Qdrant; после успешной записи помечаются `embedded = 1`.
- Ошибка эмбеддингов переводит семантический режим в `unavailable` (как сейчас), чанки остаются `embedded = 0`, индексация не падает.
- Отчёт `SyncReport.semantic` и `semanticError` сохраняют текущий смысл.

### Non-Functional Requirements
- Старые `config.json` работают без изменений (новые поля необязательные).
- Число одновременных HTTP-запросов к эмбеддингам ограничено `embedConcurrency` (по умолчанию 2).
- Секреты в сообщениях об ошибках по-прежнему редактируются через `redact`.

# Technical Design

### Current Implementation
- `src/indexing/sync.ts` `syncProject`: файлы обрабатываются пулом по `indexConcurrency` через `indexOne` и `indexer.index(f)`, чекпоинт `last_index_path` пишется после каждой пачки.
- `src/indexing/file-indexer.ts` `FileIndexer.embed(file, fresh, summary)`: вызывает `ctx.embeddings.embedBatch` только для новых чанков одного файла, затем `ctx.qdrant.ensureCollection` и `ctx.qdrant.upsert`; при ошибке ставит `semantic = 'unavailable'`.
- `src/embeddings/openai.ts` `OpenAICompatibleProvider.embedBatch`: режет вход по `batchSize` (по умолчанию 32) внутри одного вызова; межфайловых батчей нет.
- `sync.ts` уже вызывает `manifest.pathsWithUnembedded()` и принудительно переиндексирует такие файлы, поэтому незавершённые эмбеддинги доделываются при следующем sync.

### Key Decisions
- Двухфазная схема: фаза 1 не ходит в сеть для эмбеддингов, фаза 2 выполняется один раз после пула. Причина: батч формируется из чанков всех файлов, а не из одного файла.
- Источник правды для фазы 2 — SQLite (`chunks.embedded`). Так обрыв процесса не теряет очередь, и отдельная память для очереди не нужна.
- Конкурентность HTTP ограничивается отдельным параметром `embedConcurrency`, отдельно от `indexConcurrency`, потому что лимиты относятся к эмбеддинг-сервису.

### Proposed Changes
1. `src/storage/manifest.ts`: добавить `unembeddedChunks(limit)` (chunkId, fileId, path, symbol, content, contentHash, lineStart, lineEnd, chunkType, language, файловые поля для payload) и `markChunksEmbedded(ids)`.
2. `src/indexing/file-indexer.ts`: в `index()` убрать вызов `embed`; новые чанки передаются в `replaceChunks` с `done` без новых id, то есть `embedded = 0`. Метод `refreshPayloads` и Typesense-запись остаются в фазе 1.
3. Новый модуль `src/indexing/embed-pending.ts`: функция `embedPending(ctx, opts)` читает батчи через `unembeddedChunks`, вызывает `embedBatch`, делает `qdrant.ensureCollection(dim)` и `qdrant.upsert`, затем `markChunksEmbedded`. Выполняет батчи с ограничением параллелизма `embedConcurrency`.
4. `src/indexing/sync.ts`: после пула вызвать `embedPending` до `rebuildRelations`; при `unavailable` остановить фазу 2 и записать `semantic`/`semanticError` в отчёт.
5. `src/project/config.ts`: необязательные поля `embedBatchSize` (по умолчанию 96) и `embedConcurrency` (по умолчанию 2).
6. `src/embeddings/factory.ts`: передавать `batchSize` в `OpenAICompatibleProvider`, чтобы внутренний делитель не резал батч 96 на куски по 32.

### Data Models / Contracts
```typescript
// src/indexing/embed-pending.ts
export interface EmbedPendingOptions { batchSize: number; concurrency: number }
export interface EmbedPendingResult { embedded: number; status: 'ok' | 'unavailable'; error: string }
export function embedPending(ctx: MemoryContext, opts: EmbedPendingOptions): Promise<EmbedPendingResult>;

// src/storage/manifest.ts
unembeddedChunks(limit: number): PendingChunk[];
markChunksEmbedded(chunkIds: string[]): void;
```

### Architecture Diagram
```mermaid
graph LR
  S[syncProject] --> P[FileIndexer pool phase 1]
  P --> M[(SQLite chunks embedded=0)]
  P --> T[Typesense]
  S --> E[embedPending phase 2]
  E --> M
  E --> A[Embedding API]
  E --> Q[Qdrant]
```

### Risks
- Порядок данных: Qdrant получает векторы позже Typesense; поиск в гибридном режиме временно даёт только лексические результаты. Митигация: это уже поведение degraded-режима, отчёт явно показывает фазу.
- Смена `content_hash` чанка во время фазы 1 не должна приводить к записи вектора устаревшего текста: фаза 2 читает текст из SQLite, который обновляется в той же транзакции.
- Rate limit на 96 чанков с лимитом 6000 символов на вход: проверить размер запроса; при 429 уменьшить `embedBatchSize` через конфиг.
- Файлы, удалённые между фазами, не должны оставлять осиротевшие векторы: `removeFile` уже удаляет Qdrant-точки по `file_id`.

# Delivery Steps

### ✓ Step 1: Add manifest queries for pending embeddings
SQLite manifest can list unembedded chunks and mark them as embedded.

- Add `unembeddedChunks(limit)` to `src/storage/manifest.ts`, returning chunk text and the file fields needed for the Qdrant payload.
- Add `markChunksEmbedded(chunkIds)` that sets `embedded = 1` in one transaction.
- Cover both methods with unit tests on a temporary SQLite database.

### ✓ Step 2: Defer embeddings out of FileIndexer.index
File indexing writes chunks without calling the embedding API, so embedding work moves to phase 2.

- In `src/indexing/file-indexer.ts`, remove the `embed` call from `index()`.
- Save fresh chunks with `embedded = 0` through `replaceChunks`.
- Keep Typesense upsert and `refreshPayloads` for existing vectors in phase 1.
- Remove the `embed` private method and the `semantic` state from the per-file path.

### ✓ Step 3: Implement cross-file batched embedding phase
A new `embedPending` step embeds all pending chunks in shared batches after the file pool.

- Create `src/indexing/embed-pending.ts` with `embedPending(ctx, { batchSize, concurrency })`.
- Read batches with `unembeddedChunks`, call `embedBatch`, then `qdrant.ensureCollection` and `qdrant.upsert`, then `markChunksEmbedded`.
- Run batches with at most `concurrency` requests in flight.
- On embedding error, stop the phase, keep chunks with `embedded = 0`, and set status `unavailable` with a redacted message.

### ✓ Step 4: Wire embedding phase into syncProject and config
`syncProject` runs the batched embedding phase and reports its status.

- Add optional `embedBatchSize` (default 96) and `embedConcurrency` (default 2) to `src/project/config.ts`.
- In `src/indexing/sync.ts`, call `embedPending` after the file pool and before `rebuildRelations`.
- Set `report.semantic` and `report.semanticError` from the phase result.
- In `src/embeddings/factory.ts`, pass `batchSize` to `OpenAICompatibleProvider` so 96 chunks go in one request.

### ✓ Step 5: Add tests and update README for batching
Tests confirm batching, resume after failure, and the changed config.

- Add `test/unit/embed-pending.test.ts` with a mocked embedding provider: a 250-chunk run produces 3 requests of at most 96 inputs and respects `embedConcurrency`.
- Add a case where the embedding call fails: chunks stay `embedded = 0`, the status is `unavailable`, and the next run embeds them.
- Update `test/unit/sync-checkpoint.test.ts` for the two-phase flow.
- Document `embedBatchSize` and `embedConcurrency` in `README.md`.
- Run `npm run build` and `npx vitest run --exclude test/integration`.