from agents.context.field_agent import FieldAgent


class DietaryAgent(FieldAgent):
    NAME = "dietary"
    FIELD = "dietary"
    ACTION = "check_diets"
    DESCRIPTION = "Which diets a dish or a post suits, such as vegan, halal or keto."
