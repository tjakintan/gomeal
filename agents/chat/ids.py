"""Takes post ids out of replies. The model needs them for its tools, and sometimes writes them too."""
import re

ID = re.compile(r"\s*[(\[]\s*(?:post[\s_]*)?(?:ids?\b\s*[:#=]?|#)\s*\d+"
                r"(?:\s*(?:,|&|and)\s*(?:ids?\s*)?#?\d+)*\s*[)\]]", re.I)
MAYBE = re.compile(r"\s*(?:[(\[]\s*(?:[#ip][\w\s:#=,&]{0,40})?)?$", re.I)     # the start of one, or a space


def without_ids(text: str) -> str:
    """"Pizza (id 12), a classic" -> "Pizza, a classic". Links such as [Pizza](post:12) stay."""
    return ID.sub("", text)


class IdFilter:
    """The same for a reply that is still being written: holds back what may become an id."""

    def __init__(self) -> None:
        self.rest = ""

    def add(self, text: str) -> str:
        text = without_ids(self.rest + text)
        cut = MAYBE.search(text).start()
        self.rest = text[cut:]
        return text[:cut]

    def finish(self) -> str:
        rest, self.rest = self.rest, ""
        return rest
