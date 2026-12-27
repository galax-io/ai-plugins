# JDBC

`gatling-jdbc-plugin` from Galaxio, versioned by the project's Gatling line — [galaxio-artifacts.md](../../gatling-versions/references/galaxio-artifacts.md). Its own `1.x` releases compile their `javaapi` facade for Java 17, whatever the upstream README says, so taking one means a Java 17 toolchain.

Config keys: `dbUrl`, `dbUser` and `dbPassword` are required for this protocol. A JDBC-only project needs no `baseUrl` — but a holder that also builds an HTTP protocol forces it, even for a simulation that issues no HTTP request. [resource-files.md](resource-files.md).

The entry points are `org.galaxio.gatling.jdbc` for Scala and `org.galaxio.gatling.javaapi.JdbcDsl` for the facade. Two types sit in their own packages and need imports of their own, which a static import of `JdbcDsl` does not reach: `org.galaxio.gatling.javaapi.check.simpleCheckType` and `org.galaxio.gatling.javaapi.protocol.JdbcProtocolBuilder`.

## Driver

The plugin speaks JDBC; it does not ship a database driver. Put one on the runtime classpath or the run dies at connection time with `No suitable driver` — before a single query executes, and with nothing in the report to explain it. Under Gradle that means `gatlingRuntimeOnly`, not `implementation`.

## Protocol

Built from `DB`, and it belongs in the shared protocol holder, never in a case. The builder chain is `url` → `username` → `password` → pool settings; outside Scala it is `DB()` and ends with `.protocolBuilder()`. Every connection value comes from config, never a literal.

In Scala, a simulation that calls `.protocols(jdbcProtocol)` imports `org.galaxio.gatling.jdbc.Predef._` itself, even when the holder already does: the import brings the conversion to Gatling's `Protocol`, and without it the build fails with `overloaded method protocols with alternatives`.

| Setting                  | Default             | Meaning                                 |
| ------------------------ | ------------------- | --------------------------------------- |
| `maximumPoolSize`        | 10                  | Connections in the HikariCP pool        |
| `minimumIdleConnections` | 10                  | Idle connections kept open              |
| `blockingPoolSize`       | = `maximumPoolSize` | Threads running the blocking JDBC calls |
| `connectionTimeout`      | 1 minute            | Waiting for a connection from the pool  |
| `queryTimeout`           | none                | Per-statement timeout                   |

**`maximumPoolSize` is the concurrency ceiling of the test.** Leave it below the number of virtual users that reach the database and the run measures the pool, not the database: response times climb because connections are queued while the database stays idle. Size it against the injection profile — and against the server, because the ceiling on the other side is real too. PostgreSQL defaults to `max_connections = 100`; a pool of 300 exhausts the server's slots and takes down every other client of a shared environment rather than measuring it. `blockingPoolSize` follows `maximumPoolSize` on its own; set explicitly and lower, the thread pool silently becomes the narrower limit and the paragraph above stops describing the run.

## Operations

A case is `jdbc(<name>)` followed by one operation and its checks:

| Operation                       | Shape                                                         | For                              |
| ------------------------------- | ------------------------------------------------------------- | -------------------------------- |
| `query`                         | `query(<sql>)`                                                | a statement with no session data |
| `queryP` + `params`             | `queryP("… WHERE id = {id}")`, `params(id → "#{accountId}")`  | anything session-driven          |
| `insertInto` + `values`         | `insertInto(<table>, Columns(<cols>))`, `values(col → value)` | a single insert                  |
| `batch`                         | `batch(<insert>, <insert>, …)`                                | many inserts in one round trip   |
| `call` + `params` + `outParams` | `outParams(name → java.sql.Types.INTEGER)`                    | a stored procedure               |

In Scala, `Columns` needs an import of its own. `org.galaxio.gatling.jdbc.Predef._` does not bring it, and without it the build fails with `not found: value Columns`:

```scala
import org.galaxio.gatling.jdbc.Predef._
import org.galaxio.gatling.jdbc.actions.actions.Columns
```

Take the table and column names from the schema, not from an example — a query against a column that does not exist fails at run time with a driver error rather than anything Gatling explains.

## Checks

`simpleCheck` tests a predicate over the result set; `allResults` captures the whole set into the session under a name. A query returning zero rows is usually a business failure the transport layer cannot see, so check for it.

## Where The Languages Differ

- **`params` and `values` take a map** outside Scala, where they take tuple pairs.
- **`insertInto` takes the column names as plain strings** outside Scala — `insertInto(<table>, <col>, <col>)` — so there is no `Columns` to import.
- **`simpleCheck` takes an enum** outside Scala — `simpleCheckType.NonEmpty` — because a Scala function literal does not cross the facade. `allResults` becomes `allResults()`.
- **A case is a `ChainBuilder`** in the facade, so it is wrapped in `exec(...)` like any other action. In Scala the DSL does that for you.

## Parameter Binding

Session values go through `queryP` plus `params`, so that session data is never concatenated into SQL. This holds on every pin. From plugin `1.5.0` it is also enforced: a `where(...)` clause **rejects Gatling expression language**, so code that interpolated `#{}` into a `where` clause fails and must be rewritten as a parameterized query.

A value is bound by its runtime type, and a CSV feeder yields only strings, which PostgreSQL rejects for a numeric column. Convert such a column in the feeder with `transform`, not `convert`, which 3.11.x and later do not have:

```scala
val orders = csv("orders.csv").transform {
  case ("amount", value) => value.toDouble
}.circular
```

## Behavior Changes In 1.5.0

- The literal text `"NULL"` is preserved as a string instead of being coerced to SQL `NULL`. A test that relied on the coercion silently changes meaning after the upgrade.
- `where(...)` no longer accepts expression language — see Parameter Binding above.
- Error messages in reports were restructured so they do not expose row data. Any check that matched on the old error text needs updating.
