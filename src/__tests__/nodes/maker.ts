import mongoose from "mongoose";

/** Nobody else in a test: no owner or member gets nodes.manage by adding the node. */
const MAKER = new mongoose.Types.ObjectId().toString();

/**
 * The account of who adds a node in a test: open, and with nodes.manage. An
 * install token is good only while its maker is such an account (#57), so a
 * test that enrolls a runner needs one. Made once per id, in the database in
 * use; answers the id.
 */
export async function nodeMaker(id: string = MAKER): Promise<string> {
  const { UserModel } = await import("@/lib/db/models/user");
  await UserModel.updateOne(
    { _id: id },
    {
      $setOnInsert: { username: `maker-${id}`, email: `maker-${id}@test.com`, passwordHash: "x", roles: [], enabled: true },
      $addToSet: { permissions: { name: "nodes.manage", allow: true } },
    },
    { upsert: true },
  );
  return id;
}
