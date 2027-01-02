# Repository Guidelines

These instructions apply to the entire repository unless a more specific `AGENTS.md` provides additional guidance.

## Guiding Principle

Correctness is a prerequisite. When writing new code, modifying existing code, or reviewing code written by humans or AI agents, your top priority must be to minimize the cognitive load on human reviewers.

## User Identity and Privacy

- Authenticate actions on the caller's own account with the private user UUID and a verified session or token. Read the caller's identity from that session. A public UID or a user identifier in the request body cannot establish who is calling.
- Use the public UID to look up, display, or interact with another user. Ordinary users may receive only their own user UUID, including in nested response data. Keep user UUIDs out of error messages, public URLs, and filenames. Keep UUIDs used for database joins on the server. UUIDs belonging to resources such as roles and groups are separate identifiers.
- Return a user's UUID in an administrative response only when the administrative workflow needs it. Keep the UUIDs of role creators and editors in the database for auditing.
- Only two administrative endpoints may return another user's UUID. Both require an authenticated administrator with permission for that endpoint. `/user/adminGetUserInfo` returns each listed account's `result[].UUID` for profile administration. `/rbac/adminGetUserRolesByUid` returns the selected account's `result.uuid` for role changes.
- High-risk writes targeting a user account must independently authorize the administrator and require the target's public `uid` and private `uuid` in the request body. Match both in the database write. This applies to approving, editing, or clearing a user's profile and to changing roles, including blocking and unblocking. If the operation can create a profile, verify the pair against the account first.

## Project Documentation

- Read the relevant sections of [docs/README.md](docs/README.md) before proposing or implementing changes. Use its development guide as the reference for the project structure and request/data-access flow.
- For data migrations and release PRs, read the [data migration guide](docs/data-migrations.md). Keep all migration steps for one source PR in a single executable file under [migrations](migrations/), named `pr-<number>.mjs`. Put the deployment command, prerequisites, rerun behavior, and recovery instructions at the top of that file.
- For setup and configuration, consult its installation section together with `.env.template` and the current `package.json` scripts. For API work, consult its routing and request/response sections together with `src/route/router.ts` and the relevant controller DTOs.
- For persistence or search work, consult its MongoDB and Elasticsearch sections and the corresponding shared helpers. For build changes, consult its build/deployment section and the current build configuration.
- Documentation examples are illustrative and may contain outdated names, formatting, or incomplete snippets. Verify them against current code. Follow the explicit rules in this file for formatting, helper reuse, and push approval; do not reproduce an example's mistakes or execute deployment/push commands merely because they appear in the documentation.
- Include the relevant documentation and any discrepancies in the implementation plan when they affect the approach. If an authorized change makes documented behavior or setup inaccurate, update the affected documentation with the change.

## Frontend DTO synchronization

- Keep each controller DTO file self-contained. Never import or re-export another DTO file, including through type-only imports or inline `import()` types. Frontend directory layouts differ. Declare the fields each file needs locally and verify that it type-checks on its own.
- Whenever a Rosales PR merges into `develop` or `production`, use the merged commit's `src/controller/*ControllerDto.ts` files and referenced types as the source of truth. Check both KIRAKIRA-Cerasus (`composables/api/`) and KIRAKIRA-Lycoris (`src/api/`) against the same target branch. Check each production release even if the changes were already synchronized on `develop`.
- Prepare matching frontend changes alongside the backend PR. After the merge, reconcile the final request and response types with each affected frontend, including added, renamed or removed fields, types, optionality and nested structures. Update callers and verify the affected flows. Preserve frontend-specific imports and file conventions.
- Record the matching frontend PRs or commits and any remaining differences. If neither frontend needs changes, say so in the verification summary.

## Commit Messages

- Write AI repository guidelines in English. Write code comments and Git commit messages in Chinese, following the repository's existing style; see this section and Comments and Documentation below for specific requirements.

- Every new commit message must start with an appropriate gitmoji emoji, followed by a space and a concise Chinese description.
- Use the format `<gitmoji> <Chinese description>`, for example: `🐛 修复评论投票并发超时` or `📝 添加仓库开发规范`.
- Write explanatory commit bodies in Chinese as well. Keep code identifiers and established technical terms in their original form when necessary.
- Describe the actual change. Do not use an English Conventional Commits prefix in place of the required format.

## Push Approval

- Do not push commits, branches, or tags without explicit user confirmation for the pending push. A request to edit, fix, review, or commit does not authorize pushing. Previous approval does not authorize later pushes.
- Complete the local changes and relevant checks first, summarize the exact changes and results, then ask for confirmation before pushing. Keep the work local while waiting. This requirement is not covered by the small-exception policy below.

## Before Implementation

- Before implementing a feature or changing behavior, explain the proposed implementation to the user. Read-only investigation may happen first so the proposal is grounded in the existing code.
- Provide a concise, numbered plan covering the implementation steps and how the result will be verified. Identify the main modules or files involved and the existing helpers or patterns that will be reused.
- State the expected impact: user-visible behavior, affected interfaces and callers, data or schema changes, dependencies or configuration, and relevant compatibility, performance, or deployment risks. Explicitly note material uncertainties; do not claim that an impact has been verified before checking it.
- When a change requires a decision about continued support for older data formats, code paths, or callers, follow the user's explicit choice. If the user has not chosen, briefly explain the impact and ask whether to keep compatibility code or handle the transition at deployment by migrating existing data or upgrading affected callers. The user prefers the deployment-time option by default because supporting multiple behaviors over time increases the effort needed to review and maintain the code.
- Builds and deployments usually run from `develop` and `production`. When a change requires a data migration, list the steps and script paths in the description of the PR used to deploy to each affected environment, even if the feature PR already documents them. If a release PR does not exist yet, add the runnable migration script to the repository and record the pending steps for that environment. Include those steps and the script path in the release PR description when it is opened.
- Scale the detail to the task. Small changes need only a short plan and impact statement; larger changes require enough detail for the user to understand the scope and tradeoffs.
- If investigation changes the approach or reveals a materially larger impact, update the user before implementing the revised approach.
- This is a communication requirement, not an additional approval gate for already authorized implementation work. Honor any explicit request to wait for approval, and always follow the separate push-confirmation requirement above.

## TypeScript Formatting

- Follow `.editorconfig` and `eslint.config.js`: UTF-8 without a BOM, LF line endings, tabs for indentation, no trailing whitespace in code, and a final newline.
- Use single-quoted strings and omit statement-ending semicolons in new or edited TypeScript code. Use template literals for interpolation and semicolons only where required for correct parsing. Type member separators are distinct from statement terminators: retain the existing semicolon style in DTO/type declarations.
- Use trailing commas in multiline object and array literals. Put a space after commas and around binary operators and arrow tokens.
- Use spaces inside object braces (`{ videoId }`), but not inside array brackets (`[videoId]`) or parentheses (`check(videoId)`).
- Put opening braces on the same line as the statement or declaration, and write `} else {` and `} catch (error) {` on one line. Use braces and separate lines for business-logic branches rather than compressing multiple operations into one line.
- Use `const` unless reassignment is needed; use `let` for reassignment and never introduce `var`. Use strict equality checks.
- Keep imports at the top of the file and retain `.js` extensions in relative TypeScript module imports. Do not reorder unrelated imports or introduce path aliases just for a small change.
- Use descriptive camelCase variable/function names and PascalCase type names. Preserve established suffixes such as `Controller`, `Service`, `RequestDto`, `ResponseDto`, and `Schema`. Avoid cryptic abbreviations and generic names when a business-specific name is clearer.
- Follow the existing `export const nameService = async (...) => { ... }` pattern for service functions. Give exported service functions explicit parameter and return types; use existing DTOs and schema-derived types rather than duplicating shapes.
- Separate logical steps with blank lines. Simple expressions can stay on one line. Do not compress code to minimize the line count.
- Break complex types at logical boundaries, including nested generic arguments. When it helps readers compare the members of an intersection or union, put each member on its own line with a leading `&` or `|`.
- Use line breaks to group related parameters in long parameter lists, clauses in boolean conditions, and fields and operators in database queries and updates. Use descriptive names and preserve the original types, operator precedence, and business logic.
- Older files contain mixed formatting. Apply these rules to new code and necessary edits only; do not reformat whole files or copy accidental formatting inconsistencies.

## Comments and Documentation

- Unless explicitly specified otherwise, place a Chinese JSDoc comment directly above each function, including private helpers. Describe its purpose, add one `@param` for each parameter, and add `@returns` when the function returns a value. Update the comment when the behavior changes.
- Document DTO fields in Chinese, following existing inline JSDoc conventions. Keep identifiers and established technical terms in their original form.
- Place each index comment directly above its `.index()` call, inside the constructor body when the index is declared there.
- Add Chinese comments for complex logic to explain why it exists, especially concurrency, transaction boundaries, compatibility behavior, and unusual validation. Avoid comments that merely restate an obvious statement.
- Preserve useful existing Chinese comments and user-facing terminology.

Example of the expected function formatting and documentation (illustrative only):

```ts
/**
 * 获取视频点赞数
 * @param videoId 视频 ID
 * @returns 视频点赞数的查询结果
 */
export const getVideoUpvoteCountService = async (videoId: number): Promise<VideoUpvoteResponseDto> => {
	const videoUpvoteCount = await getVideoUpvoteCount(videoId)

	return {
		success: true,
		message: '获取视频点赞数成功',
		videoUpvoteCount,
	}
}
```

## Architecture and Agent Boundaries

- Before adding a shared function, ask the user and obtain explicit approval. Do not add shared functions without approval or evade this requirement by renaming them.

- Before editing, read surrounding code and comparable established, human-written implementations. Consult Git history when recent generated code obscures the original conventions. Do not reproduce a known bug or unsafe pattern just to resemble older code.
- Controllers handle HTTP requests and usually delegate their main business logic to the service for that domain. They can also call shared services directly, such as `RbacService` for access checks. Internal services need no corresponding controller. Keep coordination between business domains in the owning service. A simple HTTP handler can stand on its own.
- Keep only service modules in `src/service`. Keep domain-specific helpers private in their owning service. Place genuinely shared utilities, types, and persistence code in the existing directories for those responsibilities. Preserve response DTOs, error conventions, and public interfaces.
- Follow the directory responsibilities described in `docs/README.md`: routes in `src/route`, controller DTOs in `src/controller`, reusable utilities in `src/common`, MongoDB schemas in `src/dbPool/schema`, shared types in `src/type`, and translated text in `src/locales`.
- Register route handlers as function references in `src/route/router.ts`, not function calls. Use the project's `koaCtx` and `koaNext` types and preserve the established `ctx.body` / `await next()` flow where appropriate. Follow existing query-parameter conventions rather than introducing dynamic path parameters without a task-specific reason.
- Validate query parameters, request bodies, and cookies at runtime. Repeated query parameters can be arrays; TypeScript assertions do not validate external input.
- Follow the documented schema pattern: keep `schema`, `collectionName`, and `schemaInstance` together; derive MongoDB types with `InferSchemaType`; construct typed filters, projections, and updates using the shared `QueryType`, `SelectType`, and `UpdateType` definitions.
- Reuse the initialized MongoDB connection and obtain Elasticsearch clients through `ctx.elasticsearchClient`, passing them to services as needed. Keep search document schemas and index names together and use `EsSchema2TsType` for document data. Do not create a new connection per request. Account for replica-read freshness and the cost of immediate search-index refreshes when explaining expected impact.
- Business code should use shared database and logging helpers. If a helper lacks a required capability, extend the shared layer narrowly rather than bypassing it with direct model operations or duplicating access logic.
- Prefer the existing MongoDB session lifecycle helpers in `src/common/MongoDBSessionTool.ts` and shared CRUD helpers in `src/dbPool/DbClusterPool.ts`. Start the transaction with `createAndStartSession()` and pass the same `{ session }` to every operation that belongs to it. Explicitly commit on success, abort an active transaction on failure, and close the session on every exit path.
- Do not use `session.withTransaction()` by default or call it on a session with an active transaction. Treat transaction and commit retries as separate behavior decisions; explain the need and obtain the user's approval before introducing automatic retries or a new transaction wrapper.
- Keep changes focused on the requested behavior. By default, do not perform unrelated refactoring, add dependencies, or change interfaces without task justification.
- Avoid speculative abstractions, redundant wrappers, duplicate business logic, excessive nesting, and dead code. Prefer clear control flow and meaningful names over clever or compressed expressions.
- Do not use `any`, double type assertions, type-check suppression, or swallowed exceptions to hide a correctness problem. Validate external inputs, narrow types, and handle or propagate errors explicitly. Preserve error information required by transaction retries.
- Release sessions and other resources on every exit path. Await work whose completion affects correctness; detached work must have explicit error handling and a justified lifecycle.
- Avoid timers by default when writing or reviewing code. This applies to one-shot delays, periodic polling, and scheduled jobs regardless of the API or library. Prefer reacting to a state change or awaiting an operation's completion. When a requirement depends on time, explain why a timer is needed and account for relevant risks such as late, missed, or overlapping runs.
- The architecture and maintainability rules above are defaults, not an extra approval gate. A small, necessary exception within the authorized task is allowed after explaining the concrete reason, scope, and tradeoff to the user. Keep it local and mention it in the completion summary. This does not waive the required commit-message format or authorize unrelated work.

## Verification

- Keep Codex tests local by default. Put their test cases, fixtures, helpers, and reports in [tests/codex/](tests/codex/README.md). Keep its README tracked and its other contents ignored. Commit tests only when the user explicitly requests it.
- Run `npm run lint` for TypeScript source conventions and `npm run typecheck` for type correctness. Chinese JSDoc quality, meaningful naming, architectural boundaries, and resource lifecycles also require manual review; ESLint does not fully enforce them. Do not bulk-fix historical lint violations as part of an unrelated change.
- Run checks relevant to the change and report what was actually verified. Do not claim mocked tests demonstrate real database behavior.
- For database or concurrency changes, use the documented `local/dev-infra` environment when available, isolate test records, and clean them up afterward. Never expose credentials or modify unrelated data.
- Do not weaken tests or simply change their expectations to conceal a failure. When behavior intentionally changes, update the corresponding expectations and verify the intended outcome.
