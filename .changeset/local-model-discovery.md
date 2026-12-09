---
"@tedix/cli": minor
---

A runner now looks for Ollama, LM Studio and other model servers running on its own machine and reports their models with its other provider readings, so the Providers page can list them per machine. Add more servers with `TEDIX_LOCAL_MODEL_SERVERS=name=http://127.0.0.1:8080/v1`.
