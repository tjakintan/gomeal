from agents.context.field_agent import FieldAgent


class NutritionAgent(FieldAgent):
    NAME = "nutrition"
    FIELD = "nutrition"
    ACTION = "get_nutrition"
    DESCRIPTION = "Calories, protein, carbs, fat and so on per serving of a dish or a post."
