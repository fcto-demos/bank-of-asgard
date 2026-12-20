// The identity registry: identities.json (tracked: names, kinds, labels, gateway
// application names) and identities.local.json (gitignored: the deployment's IS agent IDs
// and client IDs) at the repository root. The same files name the components for the
// agents' token audit and for gateway-setup/moesif-dashboard/agent_dashboard.py.

import fs from "fs";
import path from "path";

const IDENTITY_FILES = ["identities.json", "identities.local.json"];

/** The local file's fields are added to the tracked file's: lists joined, values replaced. */
function mergeComponent(into, extra) {
  for (const [field, value] of Object.entries(extra)) {
    if (Array.isArray(value)) {
      const known = Array.isArray(into[field]) ? into[field] : [];
      into[field] = [...known, ...value.filter((v) => !known.includes(v))];
    } else {
      into[field] = value;
    }
  }
}

/**
 * The registry's components, keyed as in the files, with both files merged. A missing file is
 * skipped; an unreadable one is reported through `warn` and skipped.
 */
export function loadIdentities(rootDir, warn = () => {}) {
  const components = {};
  for (const name of IDENTITY_FILES) {
    const file = path.join(rootDir, name);
    if (!fs.existsSync(file)) {
      continue;
    }
    try {
      const loaded = JSON.parse(fs.readFileSync(file, "utf8"))?.components ?? {};
      for (const [key, fields] of Object.entries(loaded)) {
        if (fields && typeof fields === "object" && !Array.isArray(fields)) {
          components[key] ??= {};
          mergeComponent(components[key], fields);
        }
      }
    } catch (error) {
      warn(`${name}: ${error.message}`);
    }
  }
  return components;
}

/** The IDs a gateway records for a component: its IS agent ID and its applications' client IDs. */
export function idsOf(component) {
  const ids = Array.isArray(component.clientIds) ? component.clientIds : [];
  return [component.agentId, ...ids].filter((id) => typeof id === "string" && id.trim() !== "");
}
