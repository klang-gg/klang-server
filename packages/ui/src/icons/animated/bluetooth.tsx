// From lucide-animated (MIT, https://lucide-animated.com), adapted: see ../index.tsx.
/* eslint-disable */
import type { Variants } from 'motion/react';
import { motion, useAnimation } from 'motion/react';
import type { HTMLAttributes, Ref } from 'react';
import { forwardRef, useCallback, useImperativeHandle, useRef } from 'react';

import { cn } from '../../cn.js';

export interface BluetoothIconHandle {
  startAnimation: () => void;
  stopAnimation: () => void;
}

interface BluetoothIconProps extends HTMLAttributes<HTMLDivElement> {
  size?: number;
  /** The container (no box of its own), so `@klang/ui/icons` can find what animates it. */
  anchor?: Ref<HTMLDivElement>;
  strokeWidth?: number | string;
}

const PATH_VARIANTS: Variants = {
  normal: { pathLength: 1, opacity: 1, pathOffset: 0 },
  animate: {
    pathLength: [0, 1],
    opacity: [0, 1],
    pathOffset: [1, 0],
  },
};

const BluetoothIcon = forwardRef<BluetoothIconHandle, BluetoothIconProps>(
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
        <svg
          className={cn('own-icon', className)}
          fill="none"
          height={size}
          stroke="currentColor"
          strokeWidth={strokeWidth}
          viewBox="0 0 24 24"
          width={size}
          xmlns="http://www.w3.org/2000/svg"
        >
          <motion.path
            animate={controls}
            d="m7 7 10 10-5 5V2l5 5L7 17"
            transition={{ duration: 0.3, ease: 'easeInOut' }}
            variants={PATH_VARIANTS}
          />
          <motion.path
            animate={controls}
            d="M14.5 9.5 17 7l-5-5v4.5"
            transition={{ duration: 0.3, ease: 'easeInOut' }}
            variants={PATH_VARIANTS}
          />
        </svg>
      </div>
    );
  },
);

BluetoothIcon.displayName = 'BluetoothIcon';

export { BluetoothIcon };
