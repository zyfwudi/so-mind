from __future__ import annotations

from collections import Counter

from .memory_client import Hit, MemoryClient
from .models import Member, Recommendation

# A member's own memories say they know the topic; shared ones say it is common knowledge.
OWN_WEIGHT = 1.0
OTHER_WEIGHT = 0.5
HITS_FOR_FULL_TRUST = 3


def _strength(hits: list[Hit]) -> float:
    return sum(h.score * (OWN_WEIGHT if h.access_rule == "owner" else OTHER_WEIGHT) for h in hits)


def recommend(
    memory: MemoryClient,
    members: list[Member],
    query: str,
    *,
    k_per_member: int = 8,
    top: int = 3,
) -> list[Recommendation]:
    """Rank members by how much relevant memory *they can read*. The agent's ACL decides that.

    A reason names counts and ACL rules only. It never quotes a member's memory text or titles:
    it is shown to whoever confirms the task, who may not be allowed to read those memories.
    """
    scored: list[tuple[float, Member, list[Hit]]] = []
    for member in members:
        hits = memory.recall(query, as_member=member, k=k_per_member)
        if hits:
            scored.append((_strength(hits), member, hits))
    total = sum(s for s, _, _ in scored)
    if total <= 0:
        return []
    scored.sort(key=lambda x: x[0], reverse=True)

    out: list[Recommendation] = []
    for strength, member, hits in scored[:top]:
        rules = Counter(h.access_rule for h in hits)
        basis = ", ".join(f"{n} via {rule}" for rule, n in rules.most_common())
        # Share of the evidence, damped when it rests on very few memories.
        confidence = round((strength / total) * min(1.0, len(hits) / HITS_FOR_FULL_TRUST), 3)
        out.append(
            Recommendation(
                user_id=member.user_id,
                reason=f"{len(hits)} relevant memories readable by {member.user_id} ({basis})",
                confidence=confidence,
                memory_ids=[h.id for h in hits],
            )
        )
    return out
