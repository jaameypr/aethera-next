import { connectDB } from "./connection";
import { UserModel } from "./models/user";
import { RoleModel } from "./models/role";
import { hashPassword } from "../auth/password";

/**
 * What a new panel starts with: the admin role, and the first account from
 * the .env. Runs at every start, so the account is made only where there is
 * none at all: one that was deleted, or that the setup page made under
 * another name, must not bring back a way in with the password of the .env.
 */
export async function seed() {
  await connectDB();

  // Create default admin role
  let adminRole = await RoleModel.findOne({ name: "admin" });
  if (!adminRole) {
    adminRole = await RoleModel.create({
      name: "admin",
      description: "Full system administrator",
      permissions: [{ name: "*", allow: true }],
    });
    console.log("Created admin role");
  } else {
    console.log("Admin role already exists, skipping");
  }

  // Create initial admin user
  if (!(await UserModel.exists({}))) {
    const username = process.env.ADMIN_USERNAME || "admin";
    const email = process.env.ADMIN_EMAIL || "admin@localhost";
    const password = process.env.ADMIN_PASSWORD;

    if (!password) {
      console.warn(
        "[seed] ADMIN_PASSWORD not set — skipping admin user creation.",
      );
      console.warn("[seed] Set it in .env or use the /setup wizard.");
    } else {
      const passwordHash = await hashPassword(password);
      await UserModel.create({
        username,
        email,
        passwordHash,
        enabled: true,
        roles: [adminRole.name],
        permissions: [],
      });
      console.log(`Created admin user: ${username}`);
    }
  } else {
    console.log("There are users already, skipping the admin user");
  }

  console.log("Seed complete.");
}
