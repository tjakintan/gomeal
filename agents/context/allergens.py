"""Allergy checks done in code, never left to the model. When unsure, they exclude."""
from __future__ import annotations

import re

# ingredient.allergens tag -> words that reveal it in an ingredient name
WORDS: dict[str, list[str]] = {
    "peanut": ["peanut", "groundnut", "satay"],
    "tree_nut": ["tree nut", "mixed nut", "almond", "walnut", "cashew", "pecan", "pistachio",
                 "hazelnut", "macadamia", "brazil nut", "pine nut", "praline", "marzipan",
                 "nutella", "pesto"],
    "milk": ["milk", "butter", "cheese", "cream", "yogurt", "yoghurt", "ghee", "whey", "casein",
             "parmesan", "mozzarella", "cheddar", "ricotta", "feta", "paneer", "custard"],
    "egg": ["egg", "mayo", "meringue", "aioli"],
    "fish": ["fish", "salmon", "tuna", "cod", "anchov", "tilapia", "trout", "halibut", "sardine",
             "mackerel", "worcestershire"],
    "shellfish": ["shellfish", "shrimp", "prawn", "crab", "lobster", "crayfish", "clam", "mussel",
                  "oyster", "scallop", "squid", "octopus"],
    "wheat": ["wheat", "flour", "bread", "pasta", "spaghetti", "noodle", "macaroni", "penne",
              "couscous", "semolina", "seitan", "tortilla", "soy sauce", "panko", "cracker"],
    "soy": ["soy", "tofu", "edamame", "miso", "tempeh", "tamari"],
    "sesame": ["sesame", "tahini", "hummus", "za'atar"],
}
WORDS["gluten"] = WORDS["wheat"] + ["gluten", "barley", "rye", "malt", "bulgur", "farro", "beer"]

ALIASES = {"milk": ["dairy", "lactose"], "shellfish": ["seafood"], "fish": ["seafood"],
           "gluten": ["celiac", "coeliac"]}


def resolve(allergies: list[str]) -> tuple[list[str], list[str]]:
    """['peanuts', 'kiwi'] -> (tags for ingredient.allergens, words to look for in names)."""
    tags: set[str] = set()
    terms: set[str] = set()
    for raw in allergies:
        value = re.sub(r"[^a-z' ]+", " ", str(raw).lower())
        value = " ".join(re.sub(r"\b(allergy|allergic|allergies|to|free)\b", " ", value).split())
        if len(value) < 3:
            continue
        found = {tag for tag, words in WORDS.items()
                 if any(w in value for w in [tag.replace("_", " "), *words, *ALIASES.get(tag, [])])}
        if re.search(r"\bnuts?\b", value) and "tree_nut" not in found:
            found |= {"tree_nut", "peanut"}
        if "shellfish" in found and value.startswith("shellfish"):
            found.discard("fish")
        tags |= found
        for tag in found:
            terms.update(WORDS[tag])
        if not found:
            terms.add(value[:-1] if value.endswith("s") and len(value) > 4 else value)
    return sorted(tags), sorted(terms)


def matches(texts: list[str], terms: list[str]) -> list[str]:
    haystack = " | ".join(t.lower() for t in texts if t)
    return [term for term in terms if term in haystack]
