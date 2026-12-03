// From lucide-animated (MIT, https://lucide-animated.com), adapted: see ../index.tsx.
/* eslint-disable */
import type { Variants } from 'motion/react';
import { motion, useAnimation } from 'motion/react';
import type { HTMLAttributes, Ref } from 'react';
import { forwardRef, useCallback, useImperativeHandle, useRef } from 'react';

import { cn } from '../../cn.js';

const STRETCH_VARIANTS: Variants = {
  normal: { scaleX: 1, x: 0, opacity: 1 },
  animate: {
    scaleX: [1, 1.15, 1],
    x: [0, -2, 0],
    transition: {
      duration: 0.45,
      ease: 'easeInOut',
    },
  },
};

export interface CornerUpLeftIconHandle {
  startAnimation: () => void;
  stopAnimation: () => void;
}

interface CornerUpLeftIconProps extends HTMLAttributes<HTMLDivElement> {
  size?: number;
  /** The container (no box of its own), so `@klang/ui/icons` can find what animates it. */
  anchor?: Ref<HTMLDivElement>;
  strokeWidth?: number | string;
}

const CornerUpLeftIcon = forwardRef<CornerUpLeftIconHandle, CornerUpLeftIconProps>(
  (
    { onMouseEnter, onMouseLeave, className, size = 24, strokeWidth = 2, anchor, ...props },
    ref,
  ) => {
    const controls = useAnimation();
    const isControlledRef = useRef(false);

    useImperativeHandle(ref, () => {
      isControlledRef.current = true;
      return {
        startAnimation: () => controls.start('animate'),
        stopAnimation: () => controls.start('normal'),
      };
    });

    const handleMouseEnter = useCallback(
      (e: React.MouseEvent<HTMLDivElement>) => {
        if (isControlledRef.current) {
          onMouseEnter?.(e);
        } else {
          controls.start('animate');
        }
      },
      [controls, onMouseEnter],
    );

    const handleMouseLeave = useCallback(
      (e: React.MouseEvent<HTMLDivElement>) => {
        if (isControlledRef.current) {
          onMouseLeave?.(e);
        } else {
          controls.start('normal');
        }
      },
      [controls, onMouseLeave],
    );

    return (
      <div
        ref={anchor}
        className="contents"
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        {...props}
      >
        <motion.svg
          className={cn('own-icon', className)}
          animate={controls}
          fill="none"
          height={size}
          initial="normal"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={strokeWidth}
          variants={STRETCH_VARIANTS}
          viewBox="0 0 24 24"
          width={size}
          xmlns="http://www.w3.org/2000/svg"
        >
          <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
          <path d="M9 14 4 9l5-5" />
        </motion.svg>
      </div>
    );
  },
);

CornerUpLeftIcon.displayName = 'CornerUpLeftIcon';

export { CornerUpLeftIcon };
