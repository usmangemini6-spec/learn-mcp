Live URL: https://learn-mcp-step-06.salman-mcp.workers.dev/mcp (not deployed yet; confirm after instruction 7)

# Step 06 notes

## Which check catches which bug

I planted each bug, ran the tests, and removed it.

| Planted bug | Data matrix (`test/tenant-matrix.test.ts`) | Query check (`test/query-scope.test.ts`) |
| --- | --- | --- |
| 1. The policy's `WITH CHECK` is `true` | **Caught.** Company B's inserts for company A got past the policy and failed only on the duplicate key (`23505` instead of `42501`), on all five business tables | Passed |
| 2. A query runs outside `forTenant` | **Caught.** No company is set, so company B no longer sees its own data | Passed |
| 3. A query has no `org_id` in its `WHERE` | Passed: row-level security still hides company A's rows | **Caught.** The owner, who skips row-level security, got different rows from the Worker's role |

- Bug 2 doesn't leak: it fails closed. The matrix catches it only because it also checks that a company sees its **own** data.
- The query check works only if the database owner really skips row-level security (`BYPASSRLS` on Neon). One test checks that first.
- A new query must be added to the list in `test/query-scope.test.ts`, or the check doesn't cover it.
