// =====================
// The MySQL pool. One per process, required by everything that touches data.
// =====================
require("dotenv").config();
const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  // Optional. Only set it for a server not on MySQL's default 3306, such as a
  // throwaway test instance.
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASS,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10
})

module.exports = { pool }
