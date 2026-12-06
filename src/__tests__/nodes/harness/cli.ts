import { buildRunnerImage, down, resetNode1, status, up } from "./harness";

// The node harness by hand:
//   npx tsx src/__tests__/nodes/harness/cli.ts up      bring up what is missing
//   npx tsx src/__tests__/nodes/harness/cli.ts image   build the runner image from this checkout again
//   npx tsx src/__tests__/nodes/harness/cli.ts reset   nodes-test-node1 as a fresh machine
//   npx tsx src/__tests__/nodes/harness/cli.ts status
//   npx tsx src/__tests__/nodes/harness/cli.ts down    remove everything named nodes-test-* it made

const command = process.argv[2];
switch (command) {
  case "up": {
    const h = up();
    console.log(`Panel address for the stand-ins: ${h.panelUrl}\nRunner image: ${h.runnerImage}`);
    break;
  }
  case "image":
    buildRunnerImage();
    break;
  case "reset":
    resetNode1();
    break;
  case "status":
    console.log(status());
    break;
  case "down":
    down();
    break;
  default:
    console.error("Usage: cli.ts up|image|reset|status|down");
    process.exit(2);
}
