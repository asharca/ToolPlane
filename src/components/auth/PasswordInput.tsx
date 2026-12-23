"use client";

import {
  AnimatePresence,
  animate,
  motion,
  useReducedMotion,
} from "motion/react";
import { forwardRef, useEffect, useId, useRef } from "react";
import { useTranslations } from "next-intl";
import type { InputProps } from "@/components/motion/input";
import { PasswordReveal } from "@/components/motion/password-reveal";
import { cn } from "@/lib/utils";

export const PasswordInput = forwardRef<
  HTMLInputElement,
  Omit<InputProps, "type" | "rightIcon">
>(function PasswordInput(
  {
    label,
    value,
    defaultValue,
    onChange,
    error,
    reserveErrorLine = false,
    success: _success,
    leftIcon: _leftIcon,
    className,
    classNames,
    id: idProp,
    disabled,
    ...rest
  },
  ref,
) {
  const t = useTranslations("auth");
  const reactId = useId();
  const id = idProp ?? reactId;
  const reduce = useReducedMotion();
  const fieldRef = useRef<HTMLDivElement>(null);

  const hasError = Boolean(error);
  const errorMessage = typeof error === "string" ? error : null;

  useEffect(() => {
    if (!fieldRef.current || reduce || !hasError) return;
    animate(
      fieldRef.current,
      { x: [0, -6, 6, -4, 4, -2, 0] },
      { duration: 0.45 },
    );
  }, [hasError, reduce]);

  return (
    <div className={cn("flex flex-col gap-1.5", className, classNames?.root)}>
      {label ? (
        <label
          htmlFor={id}
          className={cn(
            "px-1 text-sm font-medium text-foreground",
            classNames?.label,
          )}
        >
          {label}
        </label>
      ) : null}

      <div ref={fieldRef} className={classNames?.field}>
        <PasswordReveal
          {...rest}
          ref={ref}
          id={id}
          value={value}
          defaultValue={defaultValue}
          onValueChange={onChange}
          disabled={disabled}
          aria-invalid={hasError || undefined}
          aria-describedby={
            errorMessage ? `${id}-error` : rest["aria-describedby"]
          }
          labels={{
            password: t("password"),
            show: t("showPassword"),
            hide: t("hidePassword"),
          }}
          inputClassName={cn(
            "h-11 rounded-lg bg-transparent",
            hasError && "border-destructive ring-2 ring-destructive/25",
            classNames?.input,
          )}
        />
      </div>

      <div className={reserveErrorLine ? "min-h-4" : "contents"}>
        <AnimatePresence initial={false}>
          {errorMessage ? (
            <motion.p
              id={`${id}-error`}
              role="alert"
              initial={
                reduce
                  ? { opacity: 0 }
                  : { opacity: 0, y: -4, filter: "blur(4px)" }
              }
              animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
              exit={
                reduce
                  ? { opacity: 0 }
                  : { opacity: 0, y: -4, filter: "blur(4px)" }
              }
              transition={{ duration: 0.2 }}
              className={cn(
                "px-1 text-xs text-destructive",
                classNames?.errorMessage,
              )}
            >
              {errorMessage}
            </motion.p>
          ) : null}
        </AnimatePresence>
      </div>
    </div>
  );
});
