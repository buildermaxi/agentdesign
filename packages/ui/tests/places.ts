import type { PlacesReport, ServerEntry } from "@opendesign/core";

/** A server the person was given two projects on. */
export const SHOP: ServerEntry = {
  origin: "https://design.example.com",
  projects: [
    { id: "5a0b", name: "Shop", writes: true },
    { id: "7c1d", name: "Bank", writes: false },
  ],
  state: { is: "in", name: "Ann", until: "2027-03-28T12:00:00.000Z" },
  busy: false,
  label: null,
  pinned: false,
  link: { lastSeen: null, problem: null, nextTry: null, paused: null },
};

/** Home lists this machine, or the project `here` of `SHOP`. */
export function placesOf({
  here = null,
  ...rest
}: Partial<Omit<PlacesReport, "here">> & { here?: string | null } = {}): PlacesReport {
  const project = SHOP.projects.find(({ id }) => id === here);
  return {
    here: project ? { origin: SHOP.origin, project: project.id, name: project.name } : null,
    away: null,
    keeps: true,
    machine: { label: null, pinned: false, state: "there" },
    servers: [],
    ...rest,
  };
}
