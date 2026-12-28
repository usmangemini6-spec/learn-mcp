Live URL: https://learn-mcp-step-06.salman-mcp.workers.dev/mcp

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

## Practice questions

Practice: 1 B, 2 C, 3 B, 4 D, 5 B, 6 A, 7 A, 8 A, 9 A, 10 B, 11 C, 12 B, 13 A, 14 B, 15 A

Score: 7/15. Missed: 3, 7, 8, 9, 11, 12, 13, 15.

## Reflection

- What I learned: Database pooling for Neon through Hyperdrive. I also connected to the database both locally and on Neon, and created a dev and a production branch in Neon.
- What was hard, and how I got past it: This topic is hard in itself, and I am weak in database administration. The new concepts, such as locking each user to their own company's data and passing the org id, are still not 100% clear to me. I worked through them with the practice questions and will revise them again.
- What I will learn next on my own: I will revise this topic again after closing this step. I will ask Claude to clarify the questions, and to show me the different options for keeping one user's or company's data secure from another.
