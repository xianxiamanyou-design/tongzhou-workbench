"""One model catalog snapshot per isolated bridge process, never a global cache."""
from functools import lru_cache


@lru_cache(maxsize=1)
def subscribed_models():
    from hermes_cli.models import _codex_catalog
    return tuple(_codex_catalog("openai-codex", False))
