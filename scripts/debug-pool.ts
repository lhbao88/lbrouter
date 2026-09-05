import { createConnection, deleteConnection, getConnectionsByProvider, getAllConnections } from "../src/store/repos.js";
import { getHealthyConnections } from "../src/strategies/connectionPool.js";

const conn = createConnection({
  provider: "groq",
  label: "dbg",
  authType: "apikey",
  credentials: { apiKey: "sk-dbg" },
  weight: 2,
  priority: 0,
  models: [{ id: "llama-3.3-70b-versatile", name: "L" }],
});

console.log("created:", JSON.stringify(conn, null, 1));
console.log("all connections providers:", getAllConnections().map((c) => `${c.label}:${c.provider}`));
console.log("byProvider('groq'):", getConnectionsByProvider("groq").map((c) => c.label));
console.log("byProvider('gq'):", getConnectionsByProvider("gq").map((c) => c.label));
console.log("healthy('groq'):", getHealthyConnections("groq").map((c) => c.label));

deleteConnection(conn.id);
