import { agentActionSchema } from "./attack-agent.types";

describe("agentActionSchema", () => {
  it("coerces explicit JSON nulls to their defaults instead of throwing", () => {
    // Models often emit null for fields they have no value for (the real crash:
    // `"summary": null` when done=true).
    const action = agentActionSchema.parse({
      reasoning: "thinking",
      tool: "nuclei",
      args: null,
      done: null,
      summary: null,
    });
    expect(action.args).toEqual({});
    expect(action.done).toBe(false);
    expect(action.summary).toBe("");
  });

  it("still accepts a well-formed finish action", () => {
    const action = agentActionSchema.parse({
      reasoning: "r",
      tool: null,
      done: true,
      summary: "all done",
    });
    expect(action.tool).toBeNull();
    expect(action.done).toBe(true);
    expect(action.summary).toBe("all done");
  });

  it("fills defaults for missing optional fields", () => {
    const action = agentActionSchema.parse({ reasoning: "r" });
    expect(action.tool).toBeNull();
    expect(action.args).toEqual({});
    expect(action.done).toBe(false);
    expect(action.summary).toBe("");
  });
});
