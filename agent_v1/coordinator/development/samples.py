"""Fresh synthetic questions. Independent of previous experiments or model decisions."""

from .adapter import observe


def question(i):
    city = dict(
        x=5,
        y=3,
        population=2 + i % 6,
        production=5.0 + i,
        food=3 + i,
        production_type="",
    )
    snap = dict(
        turn=8 + 3 * i,
        active=True,
        finished=False,
        cities={"7": city},
        units={"4": dict(x=5, y=4, moves=2, type="UNIT_WARRIOR")},
        economy=dict(gold=35 + i * 5, science_per_turn=3 + i / 2, culture_per_turn=2.5),
        available_research=["TECH_ANIMAL_HUSBANDRY", "TECH_MINING", "TECH_POTTERY"],
        available_civics=["CIVIC_FOREIGN_TRADE", "CIVIC_CRAFTSMANSHIP"],
        available_production={"7": ["UNIT_SCOUT", "UNIT_BUILDER", "BUILDING_MONUMENT"]},
        available_policies={"0": ["POLICY_DISCIPLINE", "POLICY_SURVEY"]},
    )
    scope, subject = [
        ("production", 7),
        ("research", None),
        ("civic", None),
        ("policy", 0),
    ][i % 4]
    snap["blocker"] = "choose_" + scope
    return dict(
        synthetic=True,
        map_family="fixture-" + str(i),
        split="train" if i < 8 else "dev",
        scope=scope,
        subject=subject,
        input=observe(snap, scope, subject),
    )
