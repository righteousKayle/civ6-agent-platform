"""Discoverable action schemas and the fixed arguments sent to the game."""

from dataclasses import dataclass, field
import re


ID = {"type": "integer", "minimum": 0, "maximum": 2147483647}
TILE = {"type": "integer", "minimum": 0, "maximum": 4095}
ITEM = {"type": "string", "pattern": "^[A-Z][A-Z0-9_]{0,95}$"}
BOOL = {"type": "boolean"}
CURRENCY = {"type": "string", "enum": ["gold", "faith"]}
XY = {"x": TILE, "y": TILE}
UNIT = {"unit_id": ID}
CITY = {"city_id": ID}


@dataclass(frozen=True)
class Action:
    family: str
    description: str
    parameters: dict = field(default_factory=dict)
    options: dict = field(default_factory=dict)
    optional: tuple = ()

    def schema(self):
        return {"type": "object", "properties": self.parameters,
                "required": [key for key in self.parameters if key not in self.optional],
                "additionalProperties": False}


def unit(description, operation, **parameters):
    return Action("unit", description, {**UNIT, **parameters}, {"operation": operation})


def command(description, operation, **parameters):
    return Action("unit", description, {**UNIT, **parameters}, {"command": operation})


def player(description, operation, parameters=None, **options):
    return Action("player", description, parameters or {}, {"operation": operation, **options})


ACTIONS = {
    "resolve_mandatory": Action("player", "Resolve a matching required single-player choice. Keep cities, attribute artifacts, escape by city center, acknowledge Congress or decline an emergency.",
                                {"blocker": {"type": "string", "enum": [
                                    "ENDTURN_BLOCKING_CONSIDER_DISLOYAL_CITY", "ENDTURN_BLOCKING_WORLD_CONGRESS_LOOK",
                                    "ENDTURN_BLOCKING_EMERGENCY_NEEDS_ATTENTION",
                                    "ENDTURN_BLOCKING_CONSIDER_RAZE_CITY", "ENDTURN_BLOCKING_ARTIFACT",
                                    "ENDTURN_BLOCKING_SPY_CHOOSE_ESCAPE_ROUTE", "ENDTURN_BLOCKING_SPY_CHOOSE_DRAGNET_PRIORITY",
                                ]}}, {"mandatory": True}),
    "move_unit": unit("Move an owned unit to a map tile.", "MOVE_TO", **XY),
    "melee_attack": Action("unit", "Attack a map tile with an owned melee unit.",
                           {**UNIT, **XY}, {"operation": "MOVE_TO", "attack": True}),
    "ranged_attack": unit("Ranged attack against a map tile.", "RANGE_ATTACK", **XY),
    "air_attack": unit("Air attack against a map tile.", "AIR_ATTACK", **XY),
    "fortify_unit": unit("Fortify an owned unit.", "FORTIFY"),
    "heal_unit": unit("Fortify until the unit is healed.", "HEAL"),
    "skip_unit": Action("unit", "Hold an owned unit in place for this turn, interrupting an active movement order.", UNIT, {"skip": True}),
    "sleep_unit": unit("Put an owned unit to sleep.", "SLEEP"),
    "alert_unit": unit("Set an owned unit on alert.", "ALERT"),
    "explore": unit("Enable auto-explore for an owned unit.", "AUTOMATE_EXPLORE"),
    "found_city": unit("Found a city on the settler's current tile.", "FOUND_CITY"),
    "build_improvement": unit("Build an improvement on the builder's current tile.", "BUILD_IMPROVEMENT",
                              item=ITEM),
    "repair_improvement": unit("Repair the improvement on the current tile.", "REPAIR"),
    "rush_wonder": command("Consume a builder charge to rush wonder production on the current tile.", "WONDER_PRODUCTION"),
    "rush_district": command("Consume a builder charge to rush district production on the current tile.", "DISTRICT_PRODUCTION"),
    "remove_feature": unit("Remove a feature from the current tile.", "REMOVE_FEATURE"),
    "harvest_resource": unit("Harvest a bonus resource on the current tile.", "HARVEST_RESOURCE"),
    "remove_improvement": unit("Remove the improvement from the current tile.", "REMOVE_IMPROVEMENT"),
    "pillage": unit("Pillage the improvement on the current tile.", "PILLAGE"),
    "upgrade_unit": command("Upgrade an owned unit.", "UPGRADE"),
    "promote_unit": command("Choose a promotion for an owned unit.", "PROMOTE", item=ITEM),
    "trade_route": unit("Send a trader to the city at a map tile.", "MAKE_TRADE_ROUTE", **XY),
    "spread_religion": unit("Spread the unit's religion to a city.", "SPREAD_RELIGION", **XY),
    "activate_great_person": command("Activate an owned great person on its current tile.", "ACTIVATE_GREAT_PERSON"),
    "spy_travel": unit("Send a spy to the city at a map tile.", "SPY_TRAVEL", **XY),
    "spy_mission": unit("Start a spy mission at a tile using its UNITOPERATION type.", "SPY_MISSION", item=ITEM, **XY),
    "set_production": Action("city", "Set or queue a city item. Supply coordinates for placement.",
                             {**CITY, "item": ITEM, **XY, "append": BOOL}, {"mode": "production"},
                             ("x", "y", "append")),
    "purchase_item": Action("city", "Purchase an owned city's unit or building with gold or faith.",
                            {**CITY, "item": ITEM, "currency": CURRENCY},
                            {"mode": "purchase"}),
    "purchase_plot": Action("city", "Purchase a map tile for an owned city with gold.",
                            {**CITY, **XY}, {"mode": "purchase_plot"}),
    "swap_tile": Action("city", "Swap ownership of an owned tile within range from another owned city to this city.",
                        {**CITY, **XY}, {"mode": "swap_tile"}),
    "manage_citizen": Action("city", "Lock or unlock a citizen on a tile for an owned city.",
                             {**CITY, **XY, "locked": BOOL}, {"mode": "manage_citizen"}),
    "city_ranged_attack": Action("city", "Fire an owned city's ranged attack.", {**CITY, **XY},
                                 {"mode": "attack"}),
    "research": player("Choose a technology.", "RESEARCH", {"item": ITEM},
                       table="Technologies", key="TECH_TYPE", field="Index"),
    "civic": player("Choose a civic.", "PROGRESS_CIVIC", {"item": ITEM},
                    table="Civics", key="CIVIC_TYPE", field="Index"),
    "send_envoy": player("Send one envoy to a city-state.", "GIVE_INFLUENCE_TOKEN", {"target_player": ID}),
    "appoint_governor": player("Appoint a governor.", "APPOINT_GOVERNOR", {"item": ITEM},
                               table="Governors", key="GOVERNOR_TYPE", field="Index"),
    "assign_governor": player("Assign a governor to an owned city.", "ASSIGN_GOVERNOR",
                              {**CITY, "item": ITEM}, table="Governors", key="GOVERNOR_TYPE", field="Index"),
    "promote_governor": player("Promote a governor.", "PROMOTE_GOVERNOR",
                               {"item": ITEM, "promotion": ITEM}, table="Governors", key="GOVERNOR_TYPE", field="Index"),
    "change_government": Action("player", "Switch to an unlocked government.", {"item": ITEM},
                                {"government": True}),
    "set_policy_slot": Action("player", "Set a legal policy card in a government slot.",
                              {"slot": ID, "item": ITEM}, {"policy": True}),
    "choose_pantheon": player("Choose a pantheon belief.", "FOUND_PANTHEON", {"item": ITEM},
                              table="Beliefs", key="BELIEF_TYPE", field="Hash"),
    "found_religion": player("Choose a religion after activating a Great Prophet.", "FOUND_RELIGION", {"item": ITEM},
                             table="Religions", key="RELIGION_TYPE", field="Hash"),
    "add_belief": player("Add an available belief to the player religion.", "ADD_BELIEF", {"item": ITEM},
                         table="Beliefs", key="BELIEF_TYPE", field="Hash"),
    "recruit_great_person": player("Recruit the active great person.", "RECRUIT_GREAT_PERSON", {"individual_id": ID}),
    "reject_great_person": player("Pass on the active great person.", "REJECT_GREAT_PERSON", {"individual_id": ID}),
    "patronize_great_person": player("Recruit the active great person with gold or faith.", "PATRONIZE_GREAT_PERSON",
                                     {"individual_id": ID, "currency": CURRENCY}),
    "open_diplomacy": Action("diplomacy", "Start a diplomacy interaction with a met player.",
                             {"target_player": ID, "interaction": {"type": "string", "enum": [
                                 "DIPLOMATIC_DELEGATION", "DECLARE_FRIEND", "RESIDENT_EMBASSY", "DENOUNCE",
                                 "DECLARE_SURPRISE_WAR", "DECLARE_FORMAL_WAR", "MAKE_DEAL", "MAKE_PEACE",
                             ]}}, {"mode": "open"}),
    "respond_to_deal": Action("diplomacy", "Accept or reject the specified player's current pending deal.",
                              {"target_player": ID, "accept": BOOL}, {"mode": "respond", "allow_inactive": True}),
    "respond_to_dialogue": Action("diplomacy", "Select an observed, supported reply in the current diplomacy dialogue.",
                                  {"dialogue_id": ID, "statement_serial": ID,
                                   "choice": {"type": "string", "enum": ["WELCOME", "REFUSE", "EXIT"]}},
                                  {"mode": "dialogue", "allow_inactive": True}),
    "propose_exchange": Action("diplomacy", "Propose one item from each side; currencies use GOLD and FAVOR.",
                               {"target_player": ID, "offer": ITEM, "offer_amount": ID, "request": ITEM,
                                "request_amount": ID, "offer_duration": ID, "request_duration": ID},
                               {"mode": "exchange"}, ("offer_duration", "request_duration")),
    "congress_vote": player("Set votes for one World Congress resolution.", "WORLD_CONGRESS_RESOLUTION_VOTE",
                            {"resolution": {"type": "integer", "minimum": -2147483648, "maximum": 4294967295},
                             "option": {"type": "integer", "minimum": 1, "maximum": 2},
                             "target_index": ID, "votes": ID}),
    "choose_dedication": player("Choose an available era dedication.", "COMMEMORATE", {"item": ITEM}),
    "congress_submit": player("Submit current World Congress votes.", "WORLD_CONGRESS_SUBMIT_TURN"),
    "end_turn": Action("player", "Request the normal end-turn action, subject to game blockers.", options={"end_turn": True}),
}


def validate(action, parameters):
    schema = action.schema()
    fields = schema["properties"]
    if parameters.keys() - fields.keys() or set(schema["required"]) - parameters.keys():
        raise ValueError("Action arguments do not match the schema from list_game_actions")
    if ("x" in parameters) != ("y" in parameters):
        raise ValueError("Supply x and y together")
    for key, value in parameters.items():
        spec = fields[key]
        if spec["type"] == "integer":
            valid = type(value) is int and spec["minimum"] <= value <= spec["maximum"]
        elif spec["type"] == "boolean":
            valid = isinstance(value, bool)
        elif "enum" in spec:
            valid = value in spec["enum"]
        else:
            valid = isinstance(value, str) and re.fullmatch(spec["pattern"], value)
        if not valid:
            raise ValueError(f"Invalid action argument: {key}")
