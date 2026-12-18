// Client-safe (no node:crypto): the localStorage key under which the browser keeps its model
// connections and team (providers without keys, team members and their connection ids).
// Never change the value: every browser that already saved a team reads it from here.

export const CONNECTIONS_STORAGE_KEY = "agentic-city:connections:v1"
