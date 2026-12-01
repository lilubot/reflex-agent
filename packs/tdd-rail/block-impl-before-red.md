---
on: tool
match: tool~^(?:edit|write|ast_edit)$,path_glob:**/src/** | tool~^(?:edit|write|ast_edit)$,path_glob:**/lib/** | tool~^(?:edit|write|ast_edit)$,path_glob:**/app/**
unless: path_glob:**/*.test.* | path_glob:**/*.spec.* | path_glob:**/test_*.py | path_glob:**/*_test.py | path_glob:**/*_test.go | path_glob:**/src/**/__tests__/** | path_glob:**/lib/**/__tests__/** | path_glob:**/app/**/__tests__/** | path_glob:**/src/**/__specs__/** | path_glob:**/lib/**/__specs__/** | path_glob:**/app/**/__specs__/**
when: flow:pack/tdd-child, !flow:pack/tdd-child#green
do: block
---

TDD rail (red phase): observe a failing test before editing implementation files under `src/`, `lib/`, or `app/`. Write or run a failing test first.
