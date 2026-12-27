import { type JSX, View } from "nsh";
import { Dialog } from "nsh/base";
import { reducedMotion } from "../theme/motion";

interface MotionDialogProps {
  open: boolean;
  label: string;
  description?: string;
  onOpenChange: (open: boolean) => void;
  children: JSX.Element;
}

export function MotionDialog(props: MotionDialogProps) {
  return (
    <Dialog
      open={props.open}
      animation={reducedMotion() ? "none" : "fade"}
      accessibilityLabel={props.label}
      accessibilityDescription={props.description}
      onOpenChange={event => props.onOpenChange(event.open)}
      backdropClass="bg-black/50"
      class="flex-1 items-center justify-center p-4"
      style={{ pointerEvents: "box-none" }}
    >
      <View class="w-full items-center" style={{ pointerEvents: "box-none" }}>
        {props.children}
      </View>
    </Dialog>
  );
}
