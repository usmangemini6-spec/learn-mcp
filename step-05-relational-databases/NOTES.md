# Step 05 notes: Relational Databases and Normal Forms with Neon

Live server: https://learn-mcp-step-05.salman-mcp.workers.dev/mcp
Route: Semester edition (FDE-102 course)
Hours: in class 2 · at home 8 · total 10

## What I built and how to run it

A Neon Postgres database behind the step 4 server, replacing the KV notes
tools with sales data. D1 still holds sign-in only.

- `db/migrations/0001_flat_sales.sql` — the messy spreadsheet, as Stockroom
  received it: 299 order lines, one row per line, customer and product
  details repeated on every row.
- `db/migrations/0002_1nf.sql`, `0003_2nf.sql`, `0004_3nf.sql` — the
  normalization walkthrough below, each one a real migration.
- `scripts/migrate.ts` — applies `db/migrations/*.sql` in order.
- `scripts/seed-demo-data.ts` — copies the demo company's data into my own
  company, so I see real data when I sign in.
- `npm test` — the sales tool tests run against a real Postgres. The run
  creates its own database on the server in `.dev.vars` and drops it
  afterwards.

## The tools

All three are read-only, and each one reads only the signed-in user's
company. The model picks from fixed lists and can't send SQL.

- `describe_schema` — tables, columns and keys.
- `answer_business_question` — ten named questions, each a fixed,
  parameterized query (`src/sales-queries.ts`).
- `compare_designs` — asks the flat table and the normalized tables the same
  thing and reports the differences and anomalies.

## Normalization walkthrough

### Starting point: `staging.flat_sales`

One row per order line. Customer details (`customer_name`, `customer_email`,
`customer_city`) and product details (`product_name`, `product_category`,
`unit_price`) are repeated on every row that mentions them.

**Anomalies found (prompt 4), with real data:**

- **Update anomaly.** Ali Khan and Fatima Rizvi each moved cities partway
  through the year. Only their later order rows show the new city, so the
  same person has two different cities on file depending on which row you
  read:
  ```sql
  SELECT customer_name, array_agg(DISTINCT customer_city), count(*)
  FROM staging.flat_sales GROUP BY customer_name
  HAVING count(DISTINCT customer_city) > 1;
  -- Ali Khan      {Karachi,Lahore}
  -- Fatima Rizvi  {Islamabad,Multan}
  ```
- **Insert anomaly.** There's no table for "products we sell" independent
  of sales, only `flat_sales`. Stockroom can't record a new product before
  its first sale without inventing a fake order row.
- **Delete anomaly.** Yasir Chaudhry bought exactly once. Deleting that one
  row erases his name, email and city too, even though he's a real person
  Stockroom sold something to.

### First normal form (1NF)

**Rule:** each cell holds one value, no repeating groups.

**Broken column:** `product_name`. A handful of rows cram more than one
product into the same cell, comma-separated (for example `"Ceiling Fan
56in, Brass Door Handle"`).

**Fix** (`0002_1nf.sql`): split each multi-product cell into one row per
product, looking each product's real price and category up from the rows
where it was sold alone (the combined row's price is a total, not any one
product's own price). Result: `staging.flat_sales_1nf`, every row one
product.

### Second normal form (2NF)

**Rule:** in a table with a composite key, every other column must depend
on the whole key, not part of it.

`flat_sales_1nf`'s real-world key is `(order_id, product_name)`, which
order, which product. Checked against that:
- `order_date`, `customer_name`, `customer_email`, `customer_city` depend
  on `order_id` alone.
- `product_category`, `unit_price` depend on `product_name` alone.

Both are partial dependencies, most columns only need half the key.

**Fix** (`0003_2nf.sql`): split into `staging.orders_2nf` (keyed by
`order_id`), `staging.products_2nf` (keyed by `product_name`), and
`staging.order_items_2nf` (keyed by `(order_id, product_name)`, holding
only `quantity`, the one fact that genuinely depends on both).

### Third normal form (3NF)

**Rule:** no column depends on another non-key column.

**Broken columns:** in `orders_2nf`, `customer_name`/`email`/`city` depend
on *which customer* the order belongs to, not on the order itself, the
same repetition (and the same update anomaly) as before, just one layer
down. In `products_2nf`, `product_category` depends on the category, not
on the product row.

**Fix** (`0004_3nf.sql`): `customers`, `categories` and `products` become
their own tables. `orders` and `order_items` point at them by id. This is
also where multi-tenancy is added: every table gets `org_id`, every
primary key includes it, every foreign key includes it, so a row can never
reference another company's row (checked with a real failing INSERT,
see below).

**The copy kept on purpose:** `order_items.unit_price`. Normalization says
"just look the price up in `products`", but a catalog price can change
after the sale, and an old invoice must keep showing what the customer
actually paid *then*. So the price is copied onto the order line at the
moment of sale and never updated again, `products.catalog_price` is the
*current* price, `order_items.unit_price` is the *historical* one.

### Proof the anomalies are gone

Tested against a real database (not just read, actually run):

- **Update anomaly, fixed.** `customers` has one row per person, with the
  city from their *most recent* order. `SELECT name, city FROM customers
  WHERE name IN ('Ali Khan', 'Fatima Rizvi')` now returns exactly one city
  each.
- **Insert anomaly, fixed.** Inserted `Rubber Gasket` into `products` with
  zero rows in `order_items` referencing it. Worked, no fake order needed.
- **Delete anomaly, fixed.** Deleted Yasir Chaudhry's only `order_items`
  and `orders` rows. His row in `customers` is untouched, still there.
- **Cross-tenant protection, confirmed.** Tried inserting an `orders` row
  for `org_id = 'some_other_company'` pointing at `customer_id = 1` (which
  only exists under the demo company). Postgres refused it:
  `ERROR: insert or update on table "orders" violates foreign key
  constraint "orders_org_id_customer_id_fkey"`.

### ER diagram

```mermaid
erDiagram
    CUSTOMERS ||--o{ ORDERS : places
    CATEGORIES ||--o{ PRODUCTS : groups
    PRODUCTS ||--o{ ORDER_ITEMS : "sold as"
    ORDERS ||--o{ ORDER_ITEMS : contains

    CUSTOMERS {
        text org_id PK
        int customer_id PK
        text name
        text email
        text city
    }
    CATEGORIES {
        text org_id PK
        int category_id PK
        text name
    }
    PRODUCTS {
        text org_id PK
        int product_id PK
        text name
        int category_id FK
        numeric catalog_price
    }
    ORDERS {
        text org_id PK
        int order_id PK
        int customer_id FK
        date order_date
    }
    ORDER_ITEMS {
        text org_id PK
        int order_item_id PK
        int order_id FK
        int product_id FK
        int quantity
        numeric unit_price "copy on purpose"
    }
```

## My decisions

- **The demo company.** Sample data loads under a fixed id,
  `org_demo_stockroom`, not a real company from the auth database. The
  seed script (`scripts/seed-demo-data.ts`) copies it into my own company
  so my signed-in account sees real data.
- **Why I kept the 1NF/2NF scratch tables around only until 3NF.** They
  exist to show each rule's fix as its own migration, but they're not
  part of the real design, so `0004_3nf.sql` drops them once the final
  tables are built. `staging.flat_sales` itself stays: step 5's
  `compare_designs` tool (prompt 6) reads it on purpose, to show how the
  old flat design and the new normalized one answer the same question
  differently.
- **Why city comes from the most recent order, not the first.** A
  customer's most recent address is the one Stockroom should use going
  forward; picking the oldest or a random one would just repeat the
  original bug with extra steps.

- **Why I replaced the notes tools.** The server is now about sales. Sign-in,
  `who_am_i` and `list_company_members` stay.
- **Why the flat table got an `org_id`** (`0005`). `compare_designs` reads
  it, so it needs the same company scoping as the other tables.

## Practice questions

Practice: 1 C, 2 A, 3 B, 4 B, 5 A, 6 D, 7 B, 8 C, 9 C, 10 B, 11 D, 12 C, 13 B, 14 B, 15 C

Score: 9/15. Missed: 3, 6, 8, 9, 10, 15.

## Reflection

- What I learned: I already knew about 3NF, so I didn't focus much on it. In real work we would load our own data, maybe not from Excel, and we might add it to tests first. What I mainly practised was connecting D1 and Neon, reading how the prompts are written, loading data and exploring it in local D1, cloud D1 and Neon, working with organization ids, user ids and user sign-in, and building the MCP server again, both locally and on Cloudflare. It was a very good exercise: repeating many things keeps us comfortable with them.
- What was hard, and how I got past it: The subject is getting more intense and hard. Building the MCP server again and connecting it to Neon and D1 was not easy, and I got through it by revising these concepts again and again. The SQL part itself was fine.
- What I will learn next on my own: I will practise more with databases and connectivity, connecting Better Auth, and building MCP servers.
