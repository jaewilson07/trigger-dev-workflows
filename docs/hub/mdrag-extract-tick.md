# The extraction service tick

`mdrag-extract-tick` (watchdog, jaewilson07/trigger-dev-workflows#387) calls the mdrag
extraction service once a minute. The service decides what is due, starts it in the
background and answers at once (design: jaewilson07/knowledge-extraction#13).

**It is off.** `EXTRACT_TICK_ENABLED` in `watchdog/src/lib/extractTickCore.ts` is `false`,
so the task has no cron. Once the service is deployed (jaewilson07/infra-bonker#1549),
turning it on is a pull request that sets the constant to `true`, then a watchdog deploy.

| | |
|---|---|
| Request | `POST http://mdrag-extract:8080/tick`, bearer secret, no body |
| Good answer | `202` with `{"started": <number>}`; the number is logged |
| Anything else | The run fails, naming the status and a short masked piece of the body |
| Secret | `MDRAG_EXTRACT_TICK_SECRET`, Infisical `/datacrew-space/mdrag-extract`, prod |
| Overlap | One run at a time; a run still queued after 55 s expires |
| Retries | None: the next tick is the retry |

The task container reaches the service by name on `ai-network`, which the self-hosted
supervisor adds to task containers (`DOCKER_RUNNER_NETWORKS`).
