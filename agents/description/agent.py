from agents.context.field_agent import FieldAgent


class DescriptionAgent(FieldAgent):
    NAME = "description"
    FIELD = "description"
    ACTION = "write_description"
    DESCRIPTION = "The short description of a dish, ready to use in a post, or that of a post."
