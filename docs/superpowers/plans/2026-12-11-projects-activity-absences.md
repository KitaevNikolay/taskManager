# Projects in Queues & Activity, Project Leads, Next-Year Absences, and Dayoff Ledger Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver project-based queue filtering & grouping, project-grouped activity reports with 1-to-1 project leads, next-year vacation completeness checks, and a transactional dayoff grant/workoff ledger.

**Architecture:** Projects map to existing Bitrix24 groups (`departments.group_id`) plus «Без проекта» (`group_id = 0 / NULL`). Project leadership lives on `departments.lead_id` (one lead per project, editable from both Departments and Employees). Dayoff obligations use two new SQLite tables (`dayoff_grants`, `dayoff_workoffs`) alongside `employees.dayoff_granted` as a preserved legacy baseline. Pure client aggregation helpers live in focused modules (`activityProjects.ts`, `absenceSummary.ts`, `DayoffLedger.tsx`) so logic is unit-tested with Node 24's built-in test runner (`node --import tsx --test`) and does not worsen existing `App.tsx` import cycles.

**Tech Stack:** Node.js 24 (`node:sqlite`, `node:test`), Express 5, TypeScript 5.9, `tsx`, React 19, Vite 7, `write-excel-file`, `read-excel-file`.

**Spec:** `docs/superpowers/specs/2026-12-11-projects-activity-absences-design.md`

## Global Constraints

- Multi-user tenant isolation: every read and mutation MUST scope by `user_id = uid(req)` and reject cross-user access with `400`/`403`/`404`.
- Project model: Bitrix24 group (`departments.group_id`), never mutate Bitrix24 task groups and never require additional webhook scopes.
- Project lead cardinality: at most one `lead_id` per department (`departments.lead_id`), one employee may lead multiple departments.
- Queue order safety: `PUT /queues/:empId` when filtered by project (including `?project=0`) MUST preserve hidden tasks' positions in `queue`.
- Employee form safety: `PUT /employees/:id` MUST NOT overwrite `employees.dayoff_granted`.
- Dayoff precision & migration: half-day (`0.5`) step; existing `employees.dayoff_granted` stays preserved as initial baseline; `dayoff_workoffs` changes only `to_work`/grant status and never reduces `granted`/`left`; calendar import of `dayoff` never auto-creates grants or workoffs.
- Verification gate: every task finishes with passing tests, `npm run typecheck`, and `npm run build` (for client changes).

## Review Focus

1. **Cross-tenant lead/grant/workoff IDOR:** passing another user's `employee_id`, `department_id`, `grant_id`, or `workoff_id` must fail with 400/404 and leave other tenants' rows untouched (pinned in Tasks 1 & 2).
2. **Partial queue reorder with `?project=0` and newly inserted tasks:** reordering visible tasks in a filtered project (or «Без проекта») must keep hidden tasks of other projects in their exact slots and append any brand-new task IDs without duplicates (pinned in Task 1).
3. **Concurrent/duplicate workoff submissions and float drift (`0.5` steps):** submitting the same `client_op_id` twice must be idempotent, submitting `days > remaining` must reject with 400 inside a single transaction, and deleting a workoff must reopen a closed grant (pinned in Task 2).
4. **Multi-employee task time in project activity rollup:** two employees logging 1h and 2h on the same task must roll up to 3h, 1 unique task, and 2 contributor lines — never 2 tasks or 6h — and sum across all projects including «Без проекта» must equal the report total (pinned in Task 4).
5. **Cross-year vacation boundaries & buffer employees in next-year completeness:** a vacation from `2026-12-28` to `2027-01-08` must count as 8 days in 2027 (and 4 in 2026), an employee with only sick leave must appear under «Без отпуска», and `is_buffer = 1` employees must be excluded from the «X из Y» metric (pinned in Task 5).

---

## File Map

- Modify: `server/db.ts` — idempotent migrations for `departments.lead_id`, `dayoff_grants`, `dayoff_workoffs`.
- Modify: `server/scope.ts` — extend `Department` interface and `userDepartments()` with `lead_id` and `lead_name`.
- Modify: `server/departments.ts` — support `lead_id` validation/storage in `GET/POST/PUT /departments`.
- Modify: `server/routes.ts` — `lead_departments` & `lead_department_ids` on `/employees`, stop overwriting `dayoff_granted` on `PUT /employees/:id`, clean up `lead_id`/`dayoff_grants` on `DELETE /employees/:id`, `?project=0` in `projectParam`/`queueFor`, wire `POST /employees/:id/dayoffs` positive delta to grants.
- Modify: `server/absences.ts` — `dayoffStats()` with `to_work`/`open_grants`/`legacy_granted`, CRUD + transactional/idempotent endpoints for `/dayoff-grants` and `/dayoff-workoffs`.
- Modify: `server/activity.ts` — add normalized `groupId: number | null` to `ActTask`.
- Modify: `client/src/api.ts` — update `Employee`, `Department`, `ActTask`, add `DayoffStats`, `DayoffGrant`, `DayoffWorkoff`.
- Modify: `client/src/components/Departments.tsx` — project lead selector in `DepartmentAdd` and `DepartmentsSettings`.
- Modify: `client/src/pages/Employees.tsx` — project lead multi-checkboxes & badges, read-only dayoff balance summary (no editable `dayoff_granted`), quick grant trigger.
- Modify: `client/src/pages/Queues.tsx`, `client/src/pages/QueuesLoad.tsx` — add «Без проекта» (`0`) filter option, «По проектам» grouping mode in `LoadView` with `queueStats()` metrics & lead badge, lead highlight + total load in `DistributeView`, filtered `taskIds` in `PlanModal`.
- Create: `client/src/pages/activityProjects.ts` — pure grouping/filtering helpers for Activity projects view & XLSX.
- Modify: `client/src/pages/Activity.tsx` — «По задачам» / «По проектам» toggle, project filter, `РП` badges, «По проектам» XLSX sheet.
- Create: `client/src/pages/absenceSummary.ts` — pure year-clamping & vacation completeness helpers.
- Create: `client/src/components/DayoffLedger.tsx` — grant & workoff modals, open/closed tabs, employee filter.
- Modify: `client/src/pages/Absences.tsx` — independent `summaryYear`, quick next-year switch, completeness bar & filter, `DayoffChip` + `DayoffLedger` integration.
- Modify: `client/src/styles.css` — styling for project groups, lead badges, year completeness bar, and dayoff ledger.
- Create: `tests/projects-and-queues.test.ts`, `tests/dayoff-ledger.test.ts`, `tests/activity-projects.test.ts`, `tests/absences-year.test.ts`, `tests/queues-projects.test.ts`.

---

### Task 1: DB Schema Migrations, Project Leads API & Queues `?project=0`

**Files:**
- Modify: `server/db.ts:270-315`
- Modify: `server/scope.ts:11-22`
- Modify: `server/departments.ts:37-90`
- Modify: `server/routes.ts:63-133, 397-475`
- Test: `tests/projects-and-queues.test.ts`

**Interfaces:**
- Consumes: `db`, `q`, `addCol` from `server/db.ts`; `assertEmployee` from `server/scope.ts`.
- Produces:
  - SQLite schema: `departments.lead_id INTEGER`, `dayoff_grants(id, user_id, employee_id, days, granted_on, comment, client_op_id, created_at)`, `dayoff_workoffs(id, user_id, grant_id, days, worked_on, comment, client_op_id, created_at)`.
  - `Department` in `server/scope.ts` gains `lead_id: number | null; lead_name?: string | null`.
  - `userDepartments(userId)` returns `lead_id` and `lead_name` via `LEFT JOIN employees`.
  - `GET /employees` returns each employee with `lead_departments: { id: number; group_id: number; title: string; color: string }[]`.
  - `POST /employees` & `PUT /employees/:id` accept optional `lead_department_ids?: number[]`; `PUT /employees/:id` never mutates `dayoff_granted`.
  - `POST /departments` & `PUT /departments/:id` accept optional `lead_id?: number | null`.
  - `projectParam(req)` returns `number | undefined` where `0` means «Без проекта»; `queueFor(userId, empId, groupId?: number)` handles `groupId === 0` (`COALESCE(t.group_id, 0) = 0`), `groupId > 0` (`t.group_id = ?`), and `undefined` (all).

- [ ] **Step 1: Write failing tests in `tests/projects-and-queues.test.ts`**

Create `tests/projects-and-queues.test.ts` using `node:test`, `node:assert/strict`, and a temporary `DB_PATH` in `os.tmpdir()` (set before dynamically importing server modules) plus an in-process Express test helper (or direct HTTP server on port 0) with a fake auth middleware injecting `req.user`. Include tests for:
1. `schema migration creates departments.lead_id, dayoff_grants, dayoff_workoffs`
2. `assigning department lead enforces 1 lead per project and tenant isolation` (PUT `/departments/:id` with valid employee sets `lead_id`; with another user's employee returns 400; `PUT /employees/:id` with `lead_department_ids` transfers lead from previous employee and clears unchecked departments; `DELETE /employees/:id` sets `departments.lead_id = NULL`)
3. `PUT /employees/:id does not overwrite dayoff_granted` (set `dayoff_granted = 3`, PUT employee name/position/is_buffer with or without `dayoff_granted: 0`, assert `dayoff_granted` remains `3`)
4. `GET /queues supports ?project=<groupId> and ?project=0 (no project)`
5. `PUT /queues/:empId preserves hidden tasks order when reordering filtered project or project=0`

- [ ] **Step 2: Run test to verify it fails**

Run: `node --import tsx --test tests/projects-and-queues.test.ts`
Expected: FAIL (missing `lead_id` column, `project=0` returns 400, `PUT /employees/:id` overwrites `dayoff_granted`).

- [ ] **Step 3: Add DB migrations in `server/db.ts`**

Add `addCol('departments', 'lead_id INTEGER', 'lead_id')` and `CREATE TABLE IF NOT EXISTS` for `dayoff_grants` (with `UNIQUE(user_id, client_op_id)` and index `idx_dayoff_grants_emp(user_id, employee_id, granted_on)`) and `dayoff_workoffs` (with `REFERENCES dayoff_grants(id) ON DELETE CASCADE`, `UNIQUE(user_id, client_op_id)`, and index `idx_dayoff_workoffs_grant(grant_id, worked_on)`).

- [ ] **Step 4: Update `server/scope.ts` and `server/departments.ts`**

- In `server/scope.ts`: add `lead_id?: number | null; lead_name?: string | null` to `Department`; update `userDepartments(userId)` query to `LEFT JOIN employees e ON e.user_id = d.user_id AND e.id = d.lead_id` selecting `d.*, e.name AS lead_name`.
- In `server/departments.ts`: update `withStats(userId)` similarly to include `e.name AS lead_name`; add helper `validateLead(userId: number, raw: unknown): number | null` (throws `ScopeError(400, ...)` if non-null and employee doesn't exist for `userId`); support `lead_id` in `POST /departments` and `PUT /departments/:id` (only updating `lead_id` when `'lead_id' in (req.body || {})`).

- [ ] **Step 5: Update `server/routes.ts` for employees leads, `dayoff_granted` preservation, and `?project=0`**

- Add helper `syncEmployeeLeads(userId: number, empId: number, depIds: number[])`: validates every `depId` belongs to `userId` (400 if not), clears `lead_id = NULL` where `user_id = ? AND lead_id = ?` and not in `depIds`, sets `lead_id = empId` for `depIds`.
- Add helper `leadDepartmentsOf(userId: number, empId: number)` returning `{ id, group_id, title, color }[]`.
- In `GET /employees` and `GET /queues`: attach `lead_departments: leadDepartmentsOf(u, e.id)` on each employee object.
- In `POST /employees`: call `syncEmployeeLeads` if `Array.isArray(b.lead_department_ids)`.
- In `PUT /employees/:id`: remove `dayoff_granted` from the `UPDATE employees` statement completely; call `syncEmployeeLeads` inside `q.tx` if `Array.isArray(b.lead_department_ids)`.
- In `DELETE /employees/:id`: add `UPDATE departments SET lead_id = NULL WHERE user_id = ? AND lead_id = ?` and `DELETE FROM dayoff_grants WHERE user_id = ? AND employee_id = ?` inside the transaction.
- Update `projectParam(req)`: accept `'0'` or `'none'` → return `0`; reject negative/non-integer values with 400.
- Update `queueFor(userId, empId, groupId?: number)`:
  - `groupId === 0` → `'t.responsible_id = ? AND t.status NOT IN (5,7) AND COALESCE(t.group_id, 0) = 0'`
  - `groupId !== undefined && groupId > 0` → `'t.responsible_id = ? AND t.status NOT IN (5,7) AND t.group_id = ?'`
  - `undefined` → all open tasks.
- In `POST /queues/:empId/plan`: pass `projectParam(req)` to `queueFor(u, empId, projectParam(req))` if provided.

- [ ] **Step 6: Run tests and typecheck**

Run: `node --import tsx --test tests/projects-and-queues.test.ts && npm run typecheck`
Expected: PASS, 0 TypeScript errors.

- [ ] **Step 7: Commit Task 1**

```bash
git add server/db.ts server/scope.ts server/departments.ts server/routes.ts tests/projects-and-queues.test.ts
git commit -m "feat: add department leads schema/API and no-project queue filtering"
```

---

### Task 2: Dayoff Grants & Workoffs Backend Ledger

**Files:**
- Modify: `server/absences.ts:20-251`
- Modify: `server/routes.ts:105-114`
- Test: `tests/dayoff-ledger.test.ts`

**Interfaces:**
- Consumes: `dayoff_grants`, `dayoff_workoffs`, `employees.dayoff_granted`, `absences` tables from Task 1.
- Produces:
  - `DayoffStats`: `{ granted: number; used: number; left: number; to_work: number; open_grants: number; legacy_granted: number }`.
  - `DayoffWorkoff`: `{ id: number; grant_id: number; days: number; worked_on: string; comment: string | null; created_at: string }`.
  - `DayoffGrant`: `{ id: number; employee_id: number; days: number; granted_on: string; comment: string | null; created_at: string; worked: number; remaining: number; status: 'open' | 'closed'; workoffs: DayoffWorkoff[] }`.
  - Exported `dayoffStats(userId, empId)` and `createDayoffGrant(userId, empId, input)` in `server/absences.ts`.
  - Routes on `absencesApi`:
    - `GET /dayoff-grants` (`?employee_id=&status=open|closed|all`) → `DayoffGrant[]`
    - `POST /employees/:id/dayoff-grants` (`{ days, granted_on?, comment?, client_op_id? }`) → `{ grant: DayoffGrant; stats: DayoffStats }`
    - `DELETE /dayoff-grants/:id` → `{ ok: true; stats: DayoffStats }`
    - `POST /dayoff-grants/:id/workoffs` (`{ days, worked_on, comment?, client_op_id? }`) → `{ workoff: DayoffWorkoff; grant: DayoffGrant; stats: DayoffStats }`
    - `DELETE /dayoff-workoffs/:id` → `{ ok: true; grant: DayoffGrant; stats: DayoffStats }`
  - `POST /employees/:id/dayoffs` (`{ delta }`): for `delta > 0` (half-day valid), creates a `dayoff_grants` row on `todayYmd()`; for `delta < 0`, adjusts `employees.dayoff_granted`.

- [ ] **Step 1: Write failing tests in `tests/dayoff-ledger.test.ts`**

Create `tests/dayoff-ledger.test.ts` with isolated temp SQLite DB testing:
1. `preserves legacy employees.dayoff_granted in granted/left without creating synthetic debt` (legacy `dayoff_granted = 2`, 0 grants → `granted = 2, used = 0, left = 2, to_work = 0, legacy_granted = 2`).
2. `full lifecycle: grant 1 day, take calendar dayoff, work off 0.5 + 0.5, verify metrics and history` (grant 1 → `left: 1, to_work: 1`; add calendar `dayoff` 10.02 → `left: 0, to_work: 1`; workoff 0.5 on 15.02 → `left: 0, to_work: 0.5, status: 'open'`; workoff 0.5 on 16.02 → `left: 0, to_work: 0, status: 'closed'`; both dates present in `grant.workoffs`).
3. `rejects invalid step (e.g. 0.3) and over-workoff exceeding remaining balance` (400 error, DB unchanged).
4. `idempotent grant and workoff via client_op_id` (repeating identical POST with same `client_op_id` returns existing record without double-counting).
5. `deleting a workoff reopens closed grant and restores remaining; deleting grant cascades workoffs`.
6. `tenant isolation: user B cannot read, workoff, or delete user A's grants or workoffs` (400/404).

- [ ] **Step 2: Run test to verify it fails**

Run: `node --import tsx --test tests/dayoff-ledger.test.ts`
Expected: FAIL (endpoints 404, `dayoffStats` missing `to_work`).

- [ ] **Step 3: Implement ledger logic and routes in `server/absences.ts` and update `server/routes.ts`**

- Add `roundHalf = (n: number) => Math.round(n * 2) / 2` and `parseHalfDays(raw: unknown): number` (validates finite, `> 0`, `<= 365`, `Math.abs(n * 2 - Math.round(n * 2)) < 1e-9`).
- Update `dayoffStats(userId, empId)` to compute `legacy_granted`, `journalGranted`, `granted`, `used`, `left`, `to_work`, `open_grants`.
- Implement `hydrateGrant(userId, grantRow)` attaching `workoffs`, `worked`, `remaining`, `status`.
- Implement `GET /dayoff-grants`, `POST /employees/:id/dayoff-grants`, `DELETE /dayoff-grants/:id`, `POST /dayoff-grants/:id/workoffs` (all validation + insert inside `q.tx`), `DELETE /dayoff-workoffs/:id` (inside `q.tx`).
- Emit `{ type: 'tasks', ids: [] }` on mutations so connected clients refresh.
- Update `POST /employees/:id/dayoffs` in `server/routes.ts` so `delta > 0` delegates to `createDayoffGrant(u, id, { days: delta })` and `delta < 0` adjusts `employees.dayoff_granted`.

- [ ] **Step 4: Run tests and typecheck**

Run: `node --import tsx --test tests/dayoff-ledger.test.ts tests/projects-and-queues.test.ts && npm run typecheck`
Expected: PASS, 0 TypeScript errors.

- [ ] **Step 5: Commit Task 2**

```bash
git add server/absences.ts server/routes.ts tests/dayoff-ledger.test.ts
git commit -m "feat: add transactional dayoff grants and workoffs ledger API"
```

---

### Task 3: Client Types, Project Lead UI & Queues by Project

**Files:**
- Modify: `client/src/api.ts:1-145, 243-270`
- Modify: `client/src/components/Departments.tsx:26-180`
- Modify: `client/src/pages/Employees.tsx:1-170`
- Create: `client/src/pages/queuesProjects.ts`
- Modify: `client/src/pages/Queues.tsx`
- Modify: `client/src/pages/QueuesLoad.tsx`
- Modify: `client/src/styles.css`
- Test: `tests/queues-projects.test.ts`

**Interfaces:**
- Consumes: Task 1 & Task 2 API shapes (`Department.lead_id`/`lead_name`, `Employee.lead_departments`, `Employee.dayoff.to_work`, `GET /queues?project=0|<group_id>`).
- Produces:
  - `DayoffStats`, `DayoffWorkoff`, `DayoffGrant` types in `client/src/api.ts`; `Department.lead_id`, `Department.lead_name`; `Employee.lead_departments`; `ActTask.groupId`.
  - Pure helper `groupQueuesByProject(meta: Meta | null, queues: Queue[], norm: number): ProjectQueueGroup[]` in `client/src/pages/queuesProjects.ts`.

- [ ] **Step 1: Write failing unit test for project queue grouping in `tests/queues-projects.test.ts`**

Test `groupQueuesByProject(meta, queues, norm)`:
1. Groups tasks across employees into connected `departments` (ordered by `sort_order`), then unknown Bitrix24 groups, then «Без проекта» (`groupId: 0`) last.
2. Computes project-level aggregates using `queueStats()` (`open`, `workingCount`, `overdue`, `idleEmployees`) matching `LoadView` semantics, attaches `leadId`/`leadName` from `meta.departments`, and tracks each employee's `totalOpen` across all projects alongside their project-scoped `stats`.
3. Skips empty projects when no tasks exist in them, and returns deterministic ordering.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --import tsx --test tests/queues-projects.test.ts`
Expected: FAIL (`queuesProjects.ts` does not exist).

- [ ] **Step 3: Update `client/src/api.ts` and implement `client/src/pages/queuesProjects.ts`**

- Update types in `client/src/api.ts` (`Department`, `Employee`, `ActTask`, `DayoffStats`, `DayoffWorkoff`, `DayoffGrant`).
- Implement `groupQueuesByProject(meta, queues, norm)` in `client/src/pages/queuesProjects.ts` using `queueStats` / `taskState` / `deadlineState` from `client/src/api.ts` (avoiding circular import with `QueuesLoad.tsx`).

- [ ] **Step 4: Run unit test to verify it passes**

Run: `node --import tsx --test tests/queues-projects.test.ts`
Expected: PASS.

- [ ] **Step 5: Wire Project Lead UI in `Departments.tsx` and `Employees.tsx`**

- `client/src/components/Departments.tsx`: add «Руководитель проекта» `<select>` populated from `useApp().employees` in both `DepartmentAdd` and `DepartmentsSettings` edit form; show `РП: {d.lead_name}` pill in each department row; pass `lead_id` on POST/PUT.
- `client/src/pages/Employees.tsx`:
  - Replace editable `dayoff_granted` input in the form with read-only balance summary («Доступно X · к отработке Y» + link `#/absences`).
  - Add «Руководитель проектов» checkbox list over `meta?.departments` (showing `(сейчас: Name)` if another employee currently leads that department); send `lead_department_ids` on POST/PUT and call `reloadMeta()` after save so department leads update immediately across all pages.
  - Display `РП: ...` chips with department color dots in the employee table row.
  - Do not send `dayoff_granted` on `PUT /employees/:id`.

- [ ] **Step 6: Finish Queues by Project in `Queues.tsx`, `QueuesLoad.tsx`, and `styles.css`**

- In `client/src/pages/Queues.tsx`:
  - Support `project: number | null` where `0` = «Без проекта» (fix `readProject` / `pickProject` / `writeHash` / `load` so `0` is NOT treated as falsy `null` — check `project !== null`, serialize `'0'`).
  - Add `<option value="0">Без проекта</option>` to the project `<select>`.
  - Pass `project` and `onPickProject={(g) => { pickProject(g); setMode('distribute'); }}` into `LoadView`, and pass `project` into `PlanModal` so `POST /queues/:empId/plan` sends `?project=${project}` (or visible `taskIds`).
- In `client/src/pages/QueuesLoad.tsx`:
  - In `LoadView`: add grouping switcher `По командам` / `По проектам` (when `project === null`). In «По проектам» render collapsible sections from `groupQueuesByProject`, showing color dot, title, `РП: ...`, open/working/overdue/idle stats, per-employee rows with `в проекте / всего` load hint, and button «Распределить в этом проекте →».
  - In `DistributeView`: support `project === 0` (`!t.group_id`) for free tasks; when `project > 0`, sort the project's `lead_id` first among targets with a `РП` badge.
- Add concise styles in `client/src/styles.css`.

- [ ] **Step 7: Verify typecheck, build, and tests**

Run: `npm run typecheck && npm run build && node --import tsx --test tests/*.test.ts`
Expected: PASS.

- [ ] **Step 8: Commit Task 3**

```bash
git add client/src/api.ts client/src/components/Departments.tsx client/src/pages/Employees.tsx client/src/pages/queuesProjects.ts client/src/pages/Queues.tsx client/src/pages/QueuesLoad.tsx client/src/styles.css tests/queues-projects.test.ts
git commit -m "feat: add project leads UI and project grouping/filtering in queues"
```

---

### Task 4: Activity Grouping by Project, Lead Display & XLSX Export

**Files:**
- Modify: `server/activity.ts:18-30, 138-158`
- Create: `client/src/pages/activityProjects.ts`
- Modify: `client/src/pages/Activity.tsx`
- Modify: `client/src/styles.css`
- Test: `tests/activity-projects.test.ts`

**Interfaces:**
- Consumes: `ActTask.groupId` from `server/activity.ts`; `Meta.departments` (`group_id`, `title`, `color`, `lead_id`, `lead_name`) from Task 1/3.
- Produces:
  - `server/activity.ts`: `ActTask` includes `groupId: number | null` (normalizing `0` → `null`).
  - `client/src/pages/activityProjects.ts`:
    - `ProjectActivityGroup`: `{ key: string; groupId: number | null; title: string; color: string | null; leadId: number | null; leadName: string | null; tasks: ActTask[]; seconds: number; entries: number; status: number; stage: number; other: number; perEmp: Record<number, ActCounters> }`
    - `groupActivityByProject(tasks: ActTask[], departments: Department[]): ProjectActivityGroup[]`
    - `filterTasksByProject(tasks: ActTask[], projectKey: string): ActTask[]`

- [ ] **Step 1: Write failing tests in `tests/activity-projects.test.ts`**

Test `groupActivityByProject` and `filterTasksByProject`:
1. Two employees log 3600s and 7200s on the same task in group 10 → project group has `seconds === 10800`, `tasks.length === 1`, `Object.keys(perEmp).length === 2`, and `leadId`/`leadName`/`title`/`color` resolved from `departments`.
2. Task in B24 group 99 (not in `departments`) groups under its `t.group` name with `leadName: null`; task with `groupId: null` groups under «Без проекта» sorted last.
3. Sum of `seconds` across all returned project groups (including «Без проекта») strictly equals sum of `t.seconds` across input tasks.
4. `filterTasksByProject` filters cleanly by `'all'`, `'none'`, or `'g:<groupId>'`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --import tsx --test tests/activity-projects.test.ts`
Expected: FAIL (`activityProjects.ts` does not exist).

- [ ] **Step 3: Add `groupId` to `server/activity.ts` and implement `client/src/pages/activityProjects.ts`**

- In `server/activity.ts`: add `groupId: number | null` to `ActTask`; populate via `const rawG = Number(b?.groupId) || Number(g?.id) || 0; groupId: rawG > 0 ? rawG : null`.
- In `client/src/pages/activityProjects.ts`: implement `projectKeyOf(t)`, `groupActivityByProject(tasks, departments)`, `filterTasksByProject(tasks, projectKey)`. Sort projects by `seconds DESC, tasks.length DESC`, with «Без проекта» (`key === 'none'`) always last.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --import tsx --test tests/activity-projects.test.ts`
Expected: PASS.

- [ ] **Step 5: Update `client/src/pages/Activity.tsx` and `client/src/styles.css`**

- Add project filter `<select>` in `.act-filters` (`Все проекты`, projects present in `data.tasks`, `Без проекта`) that recomputes summary cards, charts (`DayChart`, `TopTasks`), employee totals, and table rows client-side with zero extra B24 requests.
- Add view toggle in `.act-table-head`: **«По задачам»** | **«По проектам»** (combined with existing `timeFilter`).
- Render collapsible project group rows in «По проектам» showing color dot, project title, `РП: <leadName>` badge, unique task count, total duration, status/stage/other counts, and contributor chips; expanding shows that project's tasks with the same expandable event timeline.
- Show compact `РП` badge (with title listing led projects) next to employees who lead any project in the employee summary table and task events.
- Update `exportXlsx()` to accept `departments: Department[]`, add a **«По проектам»** sheet (`Проект`, `Руководитель`, `Задач`, `Участников`, `Часы`, `Записей времени`, `Смен статуса`, `Смен стадии`, `Прочих изменений`), and include local project title + `Руководитель проекта` column on the «Задачи» sheet.

- [ ] **Step 6: Verify typecheck, build, and tests**

Run: `npm run typecheck && npm run build && node --import tsx --test tests/*.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit Task 4**

```bash
git add server/activity.ts client/src/pages/activityProjects.ts client/src/pages/Activity.tsx client/src/styles.css tests/activity-projects.test.ts
git commit -m "feat: add project grouping, lead badges, and XLSX summary to Activity"
```

---

### Task 5: Next-Year Vacation Completeness & Year Selector

**Files:**
- Create: `client/src/pages/absenceSummary.ts`
- Modify: `client/src/pages/Absences.tsx`
- Modify: `client/src/styles.css`
- Test: `tests/absences-year.test.ts`

**Interfaces:**
- Consumes: `GET /absences?from=YYYY-01-01&to=YYYY-12-31`, `POST /absences`, `POST /absences/import` from `server/absences.ts`; `daysCount` from `client/src/api.ts`.
- Produces:
  - `daysInYear(a: Pick<Absence, 'date_from' | 'date_to'>, year: number): number`
  - `vacationCompleteness(employees: Employee[], absences: Absence[], year: number): { totalEligible: number; filledCount: number; missingIds: number[]; totalVacationDays: number; byEmployee: Record<number, { vacationDays: number; vacationPeriods: number; sickDays: number; dayoffDays: number; hasVacation: boolean }> }`

- [ ] **Step 1: Write failing tests in `tests/absences-year.test.ts`**

Test both pure helper logic and end-to-end server persistence/import for 2027:
1. `daysInYear` clamps `2026-12-28 .. 2027-01-08` to `8` days in `2027` and `4` days in `2026`; non-overlapping returns `0`.
2. `vacationCompleteness` excludes `is_buffer = 1` employees from `totalEligible`/`filledCount`/`missingIds`; an employee with only `type: 'sick'` or `type: 'dayoff'` in 2027 has `hasVacation: false` and is listed in `missingIds`.
3. End-to-end backend test against temp SQLite DB: manually `POST /absences` for 2027 (`2026-12-28 .. 2027-01-08`), `POST /absences/import` (dryRun + real) with 2027 rows, verify `GET /absences?from=2027-01-01&to=2027-12-31` returns them, and repeating the same `POST /absences/import` reports `duplicate` with `created: 0` without changing totals.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --import tsx --test tests/absences-year.test.ts`
Expected: FAIL (`absenceSummary.ts` does not exist).

- [ ] **Step 3: Implement `client/src/pages/absenceSummary.ts`**

Implement `daysInYear` and `vacationCompleteness` cleanly using UTC date clamping (`${year}-01-01` .. `${year}-12-31`) and `daysCount`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --import tsx --test tests/absences-year.test.ts`
Expected: PASS.

- [ ] **Step 5: Update `client/src/pages/Absences.tsx` and `client/src/styles.css`**

- Decouple `summaryYear: number` state from `start` (default current year `Number(today.slice(0, 4))`).
- Load absences for the timeline (`start..end`) and for `summaryYear` (`${summaryYear}-01-01..${summaryYear}-12-31`) — either merged range or separate `yearAbsences` state so scrolling the 2-month calendar never drops the selected year summary.
- Add year switcher bar above the summary table: `‹ {summaryYear - 1} | {summaryYear} | {summaryYear + 1} ›` plus quick pill for next year (`currentYear + 1`, e.g. `2027`) and «Показать в календаре» button jumping `start` to `${summaryYear}-01-01`.
- Render completeness summary strip (`Отпуск на {summaryYear} внесён: X из Y`, progress bar, total days) and filter segmented control: `Все` | `Без отпуска (N)` | `С отпуском (X)`.
- In the summary table: show vacation days + period count (`14 дн. (2 пер.)`), mark non-buffer employees with 0 days as `не внесён` + quick `+ Отпуск` button opening `AbsenceForm` prefilled with `type: 'vacation'` and a default date inside `summaryYear` (`summaryYear > currentYear ? `${summaryYear}-07-01` : today`).

- [ ] **Step 6: Verify typecheck, build, and tests**

Run: `npm run typecheck && npm run build && node --import tsx --test tests/*.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit Task 5**

```bash
git add client/src/pages/absenceSummary.ts client/src/pages/Absences.tsx client/src/styles.css tests/absences-year.test.ts
git commit -m "feat: add year selector and next-year vacation completeness check"
```

---

### Task 6: Dayoff Grants & Workoffs UI (`DayoffLedger`) & Final Verification

**Files:**
- Create: `client/src/components/DayoffLedger.tsx`
- Modify: `client/src/pages/Absences.tsx`
- Modify: `client/src/pages/Employees.tsx`
- Modify: `client/src/styles.css`

**Interfaces:**
- Consumes: Task 2 API (`GET /dayoff-grants`, `POST /employees/:id/dayoff-grants`, `DELETE /dayoff-grants/:id`, `POST /dayoff-grants/:id/workoffs`, `DELETE /dayoff-workoffs/:id`); `DayoffGrant`, `DayoffWorkoff`, `Employee` from `client/src/api.ts`.
- Produces:
  - `DayoffLedger({ employees, grants, onChanged, openGrantFor, onOpenGrant }: ...)` and `GrantDayoffModal` in `client/src/components/DayoffLedger.tsx`.
  - Updated `DayoffChip` in `client/src/pages/Absences.tsx` showing both `left` and `to_work` (when `> 0`).

- [ ] **Step 1: Create `client/src/components/DayoffLedger.tsx`**

Implement:
- `GrantDayoffModal`: employee select, days input (`step="0.5"`, quick buttons `0.5`, `1`, `2`), `granted_on` date (defaults to `todayYmd`), comment, generates one `client_op_id` per modal open via `crypto.randomUUID()` (fallback random hex) to guarantee idempotency on double-click/retry.
- `WorkoffModal`: shows grant context (employee, granted date, total/worked/remaining), `worked_on` date (defaults to `todayYmd`), `days` input (`step="0.5"`, max = `grant.remaining`, defaults to `grant.remaining`, quick buttons for `0.5` and full remaining), optional comment, generates `client_op_id`.
- `DayoffLedger`: tabs `К отработке (openCount)` | `Закрытые (closedCount)`, employee filter dropdown, button `+ Выдать отгул`, list of grant cards showing employee avatar/name, granted date, days (`отработано X из Y`, remaining badge), comment, list of workoffs with dates & delete (`×`) button (with confirm), `Отметить отработку` button (on open grants), and delete grant button (with confirm).

- [ ] **Step 2: Integrate `DayoffLedger` into `client/src/pages/Absences.tsx` and update `Employees.tsx`**

- In `client/src/pages/Absences.tsx`:
  - Fetch `GET /dayoff-grants` alongside absences (reloading on `version` and after grant/workoff/absence mutations).
  - Add `+ Выдать отгул` button in the page header toolbar.
  - Update `DayoffChip` and the `Отгулы` cell in `Summary`: show `дост. {d.left}`, if `d.to_work > 0` show prominent warn chip `отработать {d.to_work}`, plus `+ Выдать` button opening `GrantDayoffModal` pre-selected for that employee (remove blind `-` / `+` raw counter buttons from `Summary`).
  - Render `<DayoffLedger />` section on the page.
- In `client/src/pages/Employees.tsx`:
  - Update the `Отгулы` table cell to show `дост. {d.left}`, optional `отработать {d.to_work}` chip, and `+ Выдать` button (opening `GrantDayoffModal` from `DayoffLedger.tsx` so both entry points use the exact same journal flow).
- Add clean responsive styles in `client/src/styles.css`.

- [ ] **Step 3: Full verification & Graphify update**

Run:
1. `npm run typecheck`
2. `npm run build`
3. `node --import tsx --test tests/*.test.ts`
4. `graphify update .` (per workspace rule, to keep `graphify-out/graph.json` synchronized after code edits).
Expected: all tests PASS, 0 TS errors, clean Vite production bundle, Graphify graph updated.

- [ ] **Step 4: Commit Task 6**

```bash
git add client/src/components/DayoffLedger.tsx client/src/pages/Absences.tsx client/src/pages/Employees.tsx client/src/styles.css
git commit -m "feat: add dayoff grants and workoffs UI to Absences and Employees"
```
