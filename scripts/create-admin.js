// Creates an administrator account. Usage:
//   npm run create-admin -- --email pastor@example.com --name "Pastor Name"            (regional admin)
//   npm run create-admin -- --email you@example.com --name "Your Name" --super        (super admin)
//   npm run create-admin -- --email you@example.com --super                           (make an existing account super admin)
// A new account gets a one-time temporary password; they must change it at first sign-in.
const { pool } = require("../src/db");
const { createAdmin, promoteToSuper } = require("../src/admin");

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > -1 ? process.argv[i + 1] : ""; };
const flag = (name) => process.argv.includes(`--${name}`);

async function main() {
  const email = String(arg("email")).trim().toLowerCase(), name = String(arg("name")).trim(), isSuper = flag("super");
  if (isSuper) {
    const promoted = await promoteToSuper({ email, source: "create-admin script" });
    if (promoted) return console.log(`\n${promoted} <${email}> is now the super admin. Their password is unchanged; they will need to sign in again.\n`);
  }
  if (!email || !name) throw new Error('Usage: npm run create-admin -- --email you@example.com --name "Full Name" [--super]');
  const password = await createAdmin({ email, name, source: "create-admin script", role: isSuper ? "super_admin" : "regional_admin" });
  console.log(`\nCreated ${isSuper ? "super admin" : "regional admin"} ${name} <${email}>.\nTemporary password: ${password}\nThey will be asked to choose a new password at first sign-in.\n`);
}

main().then(() => pool.end()).catch((error) => { console.error(error.message); pool.end(); process.exit(1); });
