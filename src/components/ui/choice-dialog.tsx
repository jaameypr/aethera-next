"use client";

import { useId } from "react";
import type { LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export interface Choice<Id extends string = string> {
  id: Id;
  icon: LucideIcon;
  title: string;
  /** What choosing this does, in a sentence or two. */
  description: string;
  /** The choice that throws something away. */
  destructive?: boolean;
}

interface ChoiceDialogProps<Id extends string> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  choices: Choice<Id>[];
  cancelLabel: string;
  onChoose: (id: Id) => void;
}

/**
 * Asks which of a few ways to do something is meant. Each way is a button
 * that says what it does, so the answer is one click and nothing has to be
 * known beforehand. The first choice has the focus when the dialog opens:
 * list the harmless one first.
 */
export function ChoiceDialog<Id extends string>({
  open,
  onOpenChange,
  title,
  description,
  choices,
  cancelLabel,
  onChoose,
}: ChoiceDialogProps<Id>) {
  const baseId = useId();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <div className="grid gap-2">
          {choices.map((choice) => {
            const Icon = choice.icon;
            const titleId = `${baseId}-${choice.id}-title`;
            const descriptionId = `${baseId}-${choice.id}-description`;
            return (
              <button
                key={choice.id}
                type="button"
                aria-labelledby={titleId}
                aria-describedby={descriptionId}
                onClick={() => onChoose(choice.id)}
                className="focus-ring flex w-full cursor-pointer items-start gap-3 rounded-xl border border-input bg-control p-3.5 text-left inset-shadow-edge transition-colors hover:border-foreground/25 hover:bg-accent"
              >
                <span
                  className={cn(
                    "mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg",
                    choice.destructive
                      ? "bg-destructive-muted text-destructive"
                      : "bg-secondary text-foreground",
                  )}
                >
                  <Icon className="h-4 w-4" aria-hidden />
                </span>
                <span className="min-w-0">
                  <span id={titleId} className="block text-sm font-semibold">
                    {choice.title}
                  </span>
                  <span id={descriptionId} className="mt-0.5 block text-sm text-muted-foreground">
                    {choice.description}
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {cancelLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
