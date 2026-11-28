# SPDX-License-Identifier: Apache-2.0
from fastapi import FastAPI

app = FastAPI()


@app.get("/")
def index() -> dict[str, str]:
    return {"framework": "FastAPI", "message": "Ready to edit"}
