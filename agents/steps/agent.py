from agents.context.field_agent import FieldAgent


class StepsAgent(FieldAgent):
    NAME = "steps"
    FIELD = "steps"
    ACTION = "get_steps"
    DESCRIPTION = "Only the cooking steps, with timers, of a dish or a post."

    def brief(self, value):
        return [{"step": s.get("step_number"), "description": str(s.get("description") or "")[:300],
                 "timer": s.get("timer")} for s in value if isinstance(s, dict)][:25]
