# worker

## 0.2.0

### Minor Changes

- feat(worker,web,storage): slim modules, unify UI design system, and add multi-cloud storage federation (1/4) (#23)
- feat(storage,scripts,web): add archive role, multi-target rollover, CF D1 sharding, and federated upload (3/4) (#25)

### Patch Changes

- fix(worker): harden stats/questions CAS caches, key-lock leases, indexed queries & delete eviction (#31)
- perf(db,worker,crawler): reduce write amplification, add Cron log pruning, and apply Migration 0010 (2/4) (#24)
- fix(hardening): resolve post-merge audit P0-P2 and live verification findings (#28)
- fix(web): harden VirtualList, sanitizer, gateway headers, password prompt & settings/questions (#32)
- fix(comments,storage): harden multi-source comment paging, child-read fallback & Hrana checks (#30)
- fix(scripts): fail-closed cloud upload progress, remote state protection & local script hardening (#33)
- fix(worker,web): harden stats cache invalidation, questions R2 stream cleanup, and VirtualList scroll reset (#29)
- Updated dependencies
- Updated dependencies
  - shared@0.2.0

## 0.1.6

### Patch Changes

- fix(worker,shared): harden R2 cache validation, forceRewriteBody, and degraded propagation (2/6) (#17)
- fix(scripts): harden image/comment/gap repair scripts and smoke-test fail-closed recovery (6/6) (#22)
- fix(ci,release): harden deploy/release workflows and auto-discover regression tests (1/6) (#16)
- fix(scripts): harden local-sync, harvest, and cloudflare upload locks/signals/validation (5/6) (#21)
- Updated dependencies
  - shared@0.1.6

## 0.1.5

### Patch Changes

- fix(worker,audit): resolve round 3 comment offload, AI budget/auth, and D1 indexing findings (#13)
- Updated dependencies
  - shared@0.1.5

## 0.1.4

### Patch Changes

- fix(security,worker): resolve round 2 auth, following CAS, and pagination audit findings (#11)
- shared@0.1.4

## 0.1.3

### Patch Changes

- fix(security,worker,web): resolve round 1 security, lock fencing, cache, and schema audit findings (#9)
- Updated dependencies
  - shared@0.1.3

## 0.1.2

### Patch Changes

- fix: 修复全链路安全校验、前后端分页契约、设置页无障碍与响应式布局 (#7)
- shared@0.1.2

## 0.1.1

### Patch Changes

- 54decfd: 引入 GitHub App 机器人 + Changesets 自动发版与部署流程
- shared@0.1.1
