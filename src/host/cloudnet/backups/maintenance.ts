import { HostError } from "../../errors";
import { taskOnConsole, type ServiceControl } from "./control";
import type { BackupJournal } from "./journal";

/**
 * Keeps CloudNet from starting a service by itself while its folder is
 * replaced. A game mode that keeps a number of services running has a
 * stopped one back within a fraction of a second; in maintenance it has
 * not, while a start by hand still works.
 *
 * Maintenance is the whole game mode's: its other services let no normal
 * player in meanwhile. So it is on only where CloudNet would start the
 * service, only if it was off, and off again as soon as the service runs.
 * Which game modes the runner switched is noted before it does, so one that
 * was killed in between leaves none in maintenance.
 */
export class Maintenance {
  private turn: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly d: {
      control: Pick<ServiceControl, "task" | "setMaintenance">;
      journal: BackupJournal;
    },
  ) {}

  /** One after the other: two restores of one game mode share its maintenance. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const run = this.turn.then(work);
    this.turn = run.catch(() => {});
    return run;
  }

  on(task: string, service: string): Promise<void> {
    return this.inTurn(async () => {
      const { control, journal } = this.d;
      const facts = await control.task(task);
      const held = Object.hasOwn(journal.now.maintenance, task);
      // Off by itself, or the owner's own maintenance: not the runner's to switch.
      if (!facts || (!held && (facts.maintenance || facts.minServices < 1))) return;
      // Asked before it is noted: what cannot be switched on could never be switched off again.
      if (taskOnConsole(task) === null) {
        throw new HostError(
          "REFUSED",
          "CloudNet starts this service by itself, and its game mode has a name CloudNet's console does not take: it cannot be kept from that, so nothing was restored",
        );
      }
      await journal.change((j) => {
        j.maintenance[task] = [...new Set([...(held ? j.maintenance[task] : []), service])];
      });
      if (!facts.maintenance) await control.setMaintenance(task, true);
    });
  }

  /** `service` needs it no more; off with the last one. */
  off(service: string): Promise<void> {
    return this.inTurn(async () => {
      const { control, journal } = this.d;
      for (const [task, services] of Object.entries(journal.now.maintenance)) {
        if (!services.includes(service)) continue;
        const left = services.filter((one) => one !== service);
        if (!left.length) await control.setMaintenance(task, false);
        await journal.change((j) => {
          if (left.length) j.maintenance[task] = left;
          else delete j.maintenance[task];
        });
      }
    });
  }

  /** Gives up on it for `service`; what stays in maintenance for good by that, or null. */
  forget(service: string): Promise<string | null> {
    return this.inTurn(async () => {
      const { journal } = this.d;
      let stays: string | null = null;
      await journal.change((j) => {
        for (const [task, services] of Object.entries(j.maintenance)) {
          if (!services.includes(service)) continue;
          const left = services.filter((one) => one !== service);
          if (left.length) j.maintenance[task] = left;
          else {
            delete j.maintenance[task];
            stays = task;
          }
        }
      });
      return stays;
    });
  }
}
