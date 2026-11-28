# SPDX-License-Identifier: Apache-2.0
"""Prepare one local chat turn and run it against the fork's CPU model."""
from contextlib import redirect_stdout
import json
import sys

from crewai import LLM
from crewai.flow.flow import Flow, listen, start


class ChatFlow(Flow):
    @start()
    def prepare_message(self):
        return [
            {"role": "system", "content": self.state["instructions"]},
            {"role": "user", "content": self.state["message"]},
        ]

    @listen(prepare_message)
    def generate(self, messages):
        model = LLM(model="openai/smollm2", base_url=self.state["model_url"],
                    api_key="local", max_tokens=40, temperature=0)
        return model.call(messages)


if __name__ == "__main__":
    inputs = json.load(sys.stdin)
    with redirect_stdout(sys.stderr):
        answer = ChatFlow().kickoff(inputs=inputs)
    print(json.dumps({"answer": answer}))
