const { Pool } = require("pg");
const isLocalDocker = process.env.DB_SSL === "false";
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isLocalDocker ? false : { rejectUnauthorized: false }
});
module.exports = pool;
