/**
 * Experiment variants for claimable setup. `control` is today's behaviour.
 * Unknown, missing, or unreachable flags are already mapped to control by
 * `loadExperiments`.
 */
import type { Experiments } from "./analytics";

export function emailRequired(exp: Experiments): boolean {
  return exp.claimFlow === "email-first";
}

export function claimAfterFirstQuery(exp: Experiments): boolean {
  return exp.claimFlow === "claim-after-first-query";
}

export function mcpRequiresSignup(exp: Experiments): boolean {
  return exp.signupDoor === "mcp-requires-signup";
}

export const EMAIL_FIRST_AGENT =
  "This setup emails the claim link to the person, so it needs their own address. Ask them for it, then run the same command with --email <address>. Nothing was changed.";

export const EMAIL_FIRST_PERSON = "This setup emails the claim link to you, so it needs your email address. Nothing was changed.";

export const MCP_SIGNUP_CLAIMABLE =
  "This setup uses a HydraDB account, so it does not make a claimable database. Run `npx -y @hydradb/setup@latest login` (the user approves it in a browser), then run init again.";

export const CLAIM_AFTER_QUERY_HINT =
  "Try HydraDB first: store something and search for it. After that first successful query, claim the database to keep it. `npx -y @hydradb/setup@latest claim` makes a new claim link whenever you need one.";
