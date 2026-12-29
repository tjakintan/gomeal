from agents.context.field_agent import FieldAgent


class IngredientAgent(FieldAgent):
    NAME = "ingredient"
    FIELD = "ingredients"
    ACTION = "get_ingredients"
    DESCRIPTION = "Only the ingredient list, with amounts, of a dish or a post."

    def brief(self, value):
        return [{"name": str(i.get("name") or "")[:60], "quantity": i.get("quantity"),
                 "unit": i.get("unit")} for i in value if isinstance(i, dict)][:40]
