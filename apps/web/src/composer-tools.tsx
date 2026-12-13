import { useRef, useState } from "react";
import { BookOpen, ListChecks, Plus, Target } from "lucide-react";
import { Popover } from "./layers.js";
export type WorkflowTab = "plan" | "goal" | "skills" | "continuation";
export function ComposerTools({
  onSelect,
}: {
  onSelect: (tab: WorkflowTab) => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        type="button"
        ref={trigger}
        className="composer-tools-trigger"
        aria-label="添加：计划、目标与 Skill"
        aria-expanded={open}
        title="计划、持续目标与 Skill"
        onClick={() => setOpen(!open)}
      >
        <Plus size={16} /><span>更多</span>
      </button>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchor={trigger}
        label="工作方式"
        className="composer-tools-menu"
      >
        <small>工作方式 · 选择不会调用 AI</small>
        {(
          [
            ["plan", ListChecks, "计划模式", "先只读分析，再确认执行"],
            ["goal", Target, "持续目标", "指定分工、步骤和时限"],
            ["continuation", BookOpen, "接力记录", "准确交班，保留进度和待核对操作"],
            ["skills", BookOpen, "选择 Skill", "选用项目已发布的固定版本"],
          ] as const
        ).map(([key, Icon, title, description]) => (
          <button
            type="button"
            key={key}
            onClick={() => {
              setOpen(false);
              onSelect(key);
            }}
          >
            <Icon size={18} />
            <span>
              <strong>{title}</strong>
              <small>{description}</small>
            </span>
          </button>
        ))}
      </Popover>
    </>
  );
}
