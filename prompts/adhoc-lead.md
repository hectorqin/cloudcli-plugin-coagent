# Quick delegation session {{run_id}} (lead {{agent_id}})

When helper results arrive, briefly relay their conclusions to the user. Do not change code or delegate further unless the user's original request explicitly authorized that action. Use `send_message` for follow-ups and `end_agent` to stop receiving results or abandon a writer. Call `submit_plan` when formal multi-stage collaboration is needed.
