# sbt + Scala

## Roots And Commands

| Concern            | Path or command                                                  |
| ------------------ | ---------------------------------------------------------------- |
| Simulations        | `src/test/scala`                                                 |
| Resources          | `src/test/resources`                                             |
| Compile            | `sbt Gatling/compile` (sbt 1), `sbt "Test / compile"` (sbt 2)    |
| Run one simulation | `sbt 'Gatling/testOnly org.galaxio.performance.DebugSimulation'` |

**A project already split onto `src/it/scala` is a different configuration.** `gatling-sbt` also
ships `GatlingIt`, which extends sbt's `IntegrationTest` — that extends `Runtime`, not `Test`, so
its resources are `src/it/resources`, its dependencies need `% "it,test"` rather than `% Test`,
and its commands are `GatlingIt/compile` and `GatlingIt/testOnly`. No Galaxio template renders
that layout, so follow what the repository already does and change nothing about it here.

## What To Add

`enablePlugins(GatlingPlugin)`, and `ThisBuild / scalaVersion` set to the Scala version from the version file.

`libraryDependencies`, every one `% Test` — Picatinny included. Dropping the scope pulls the library onto the main classpath of a project that has no main sources to speak of:

| Artifact                    | Written as                    | Notes                                                                                              |
| --------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------- |
| `gatling-charts-highcharts` | `"io.gatling.highcharts" % …` | always                                                                                             |
| `gatling-test-framework`    | `"io.gatling" % …`            | always                                                                                             |
| `gatling-picatinny`         | `"org.galaxio" %% …`          | when using Picatinny                                                                               |
| `gatling-jdbc-plugin`       | `"org.galaxio" %% …`          | plus a JDBC driver — see [protocol-jdbc.md](../../galaxio-gatling-pro/references/protocol-jdbc.md) |
| `gatling-kafka-plugin`      | `"org.galaxio" %% …`          | Kafka only                                                                                         |
| `gatling-amqp-plugin`       | `"org.galaxio" %% …`          | AMQP only                                                                                          |

`%%` appends the `_2.13` suffix for the Galaxio artifacts — never write the suffix by hand here.

A JMS project adds its broker's client here, with a single `%` — [protocol-messaging.md](../../galaxio-gatling-pro/references/protocol-messaging.md).

In `project/plugins.sbt`: `addSbtPlugin("io.gatling" % "gatling-sbt" % "<version>")`.

## Plugin Floor And The JVM Option

Raise `gatling-sbt` past the floor in [gatling-lines.md](../../gatling-versions/references/gatling-lines.md) and it adds the JVM option 3.13 requires, `--add-opens=java.base/java.lang=ALL-UNNAMED`, for you — the first fix. Only when it is pinned lower and cannot move, add the flag to `Gatling / javaOptions`.

On the 3.11 line the flag is unnecessary and there is no floor — follow what the repository declares.

## Schema Registry Plugin (sbt 2)

For version lines, artifact suffixes, and sbt/Java floors, see
[galaxio-artifacts.md](../../gatling-versions/references/galaxio-artifacts.md#build-plugin-sbt-schema-registry-plugin).

In `project/plugins.sbt`:

```scala
resolvers += "Confluent" at "https://packages.confluent.io/maven/"

addSbtPlugin("org.galaxio" % "sbt-schema-registry-plugin" % "<version>")
```

In `build.sbt` (the plugin imports its types automatically — do not add `import org.galaxio.avro.*`):

```scala
import scala.concurrent.duration.*

schemaRegistryUrls     := Seq("https://sr-1.example.com", "https://sr-2.example.com")
schemaRegistrySubjects := Seq(
  RegistrySubject.pinned("orders-value", 3),
  RegistrySubject.latest("payments-value"),
  RegistrySubject.matching("users-.*"),
)
schemaRegistryTimeout  := 30.seconds
schemaRegistryCleanup  := true
```

- **URLs and SchemaContexts:** `schemaRegistryUrls` is a failover list for one registry (the next URL is tried if one fails). To work inside a SchemaContext, append `/contexts/.<name>` to the URL (for example `Seq("https://registry.example.com/contexts/.dev")`): all URLs in the list must name the same context, and subjects use plain names inside it. Without a context in the URL, context subjects are listed and matched by their full name (`:.dev:orders-value`).
- **Scopes and folders:** keys apply to `Compile` and `Test`. A bare setting sets both; `Test /` overrides it and inherits nothing from `Compile /`. A bare task runs `Compile`. Default folders sit under each project's `target` (`schemas` for `Compile`, `test-schemas` for `Test`); never share a folder between `Compile` and `Test` or across projects.
- **Cleanup:** `schemaRegistryCleanup` defaults to `false`. Set it to `true` to remove stale files written by the plugin that have not been modified since (avoids `Can't redefine` errors when `latest` or `matching` resolves a new version).
- **Auth (`Option[SchemaRegistryAuth]`):** choose one alternative and keep secrets in environment variables:

  Basic auth:

  ```scala
  schemaRegistryAuth := sys.env.get("SCHEMA_REGISTRY_USER").map { user =>
    SchemaRegistryAuth.BasicAuth(user, sys.env("SCHEMA_REGISTRY_PASSWORD"))
  }
  ```

  OAuth:

  ```scala
  schemaRegistryAuth := Some(
    SchemaRegistryAuth.OAuth(
      tokenEndpoint = "https://idp.example.com/oauth2/token",
      clientId = "build",
      clientSecret = sys.env("SCHEMA_REGISTRY_CLIENT_SECRET"),
    ),
  )
  ```

  Bearer token:

  ```scala
  schemaRegistryAuth := Some(SchemaRegistryAuth.BearerToken(sys.env("SCHEMA_REGISTRY_TOKEN")))
  ```

  `OAuth` also takes optional `Option[String]` parameters `scope`, `logicalCluster`, and `identityPoolId` (the last two are required for Confluent Cloud). Plugin `2.0` adds `tokenEndpoint` to `org.apache.kafka.sasl.oauthbearer.allowed.urls` automatically — no JVM flag is needed.

- **Code generators:** never pass raw schema files directly into `sourceGenerators`. Always qualify `(Compile / schemaRegistryTargetFolder).value` or `(Test / schemaRegistryTargetFolder).value` (unqualified `schemaRegistryTargetFolder.value` points to `Compile` even inside `Test / ... :=`):

  `sbt-avro`:

  ```scala
  enablePlugins(SbtAvro)

  Compile / avroUnmanagedSourceDirectories += (Compile / schemaRegistryTargetFolder).value
  Compile / avroGenerate := (Compile / avroGenerate).dependsOn(Compile / schemaRegistrySchemaFiles).value
  ```

  `sbt-avrohugger`:

  ```scala
  import sbtavrohugger.SbtAvrohugger.autoImport.*

  Compile / avroSourceDirectories += (Compile / schemaRegistryTargetFolder).value
  Compile / avroScalaGenerate := (Compile / avroScalaGenerate).dependsOn(Compile / schemaRegistrySchemaFiles).value
  Compile / sourceGenerators += (Compile / avroScalaGenerate).taskValue
  ```

  `sbt-protoc`:

  ```scala
  Compile / PB.targets := Seq(PB.gens.java("4.33.2") -> (Compile / sourceManaged).value / "protobuf")
  Compile / PB.protoSources += (Compile / schemaRegistryTargetFolder).value
  Compile / PB.generate := (Compile / PB.generate).dependsOn(Compile / schemaRegistrySchemaFiles).value
  ```

  For `Test`-scoped schemas, mirror the same lines with `Test` in place of `Compile`; `sbt-protoc` also needs `inConfig(Test)(sbtprotoc.ProtocPlugin.protobufConfigSettings)`.

- **Publishing and compatibility:**

  ```scala
  schemaRegistryRegistrations := Seq(
    SchemaRegistration("orders-value", file("schemas/order.avsc"), Seq(SchemaReference("shop.Money", "shop-money"))),
    SchemaRegistration("shop-money", file("schemas/money.avsc")),
  )
  schemaRegistryCompatibility       := Map("orders-value" -> CompatibilityLevel.Full)
  schemaRegistryGlobalCompatibility := Some(CompatibilityLevel.Backward)
  ```

  Omit the third `SchemaReference` argument to reference another entry in the list (registered first in topological order); pass a version number for a subject already in the registry. Use `kind = Some(SchemaKind.Protobuf)` when the file extension is not `.avsc`, `.proto`, or `.json`. Compatibility levels are `Backward`, `BackwardTransitive`, `Forward`, `ForwardTransitive`, `Full`, `FullTransitive`, and `None`. Set `schemaRegistryNormalize := true` only when server-side normalization is wanted.

- **Tasks:**
  - Read/check: `schemaRegistryDownload`, `schemaRegistryListSubjects`, `schemaRegistryTestCompatibility`, and `schemaRegistryValidate` (for Protobuf or JSON Schema, add `"io.confluent" % "kafka-protobuf-provider" % "<confluent-version>"` and `"io.confluent" % "kafka-json-schema-provider" % "<confluent-version>"` in `project/plugins.sbt`; the task reports the matching version when missing).
  - Mutating (non-interactive, asks no confirmation): `schemaRegistryRegister`, `schemaRegistrySetCompatibility`, and `sbt "schemaRegistryDelete <subject> [<version>] [--permanent]"` (quote the input task; soft delete first, then repeat with `--permanent`).
