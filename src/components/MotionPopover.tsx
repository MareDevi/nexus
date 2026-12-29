import { signal } from "nsh";
import { Popover, type Placement, type PopoverProps } from "nsh/base";
import { popupTransition, reducedMotion } from "../theme/motion";

const fromTrigger = {
  top: "translate-y-2",
  bottom: "-translate-y-2",
  left: "translate-x-2",
  right: "-translate-x-2",
};

export function MotionPopover(props: Pick<PopoverProps,
  "open" | "onOpenChange" | "onPosition" | "placement" | "align" | "offset" | "trigger" | "children"
>) {
  const side = signal<Placement>(props.placement ?? "bottom");
  return (
    <Popover
      open={props.open}
      onOpenChange={props.onOpenChange}
      placement={props.placement}
      align={props.align}
      offset={props.offset}
      trigger={props.trigger}
      onPosition={event => {
        side.set(event.placement);
        props.onPosition?.(event);
      }}
      popupStyle={popupTransition(true)}
      popupStartingClass={reducedMotion() ? null : `opacity-0 ${fromTrigger[side()]}`}
      popupEndingStyle={reducedMotion() ? {} : { ...popupTransition(false), opacity: 0 }}
    >
      {props.children}
    </Popover>
  );
}
