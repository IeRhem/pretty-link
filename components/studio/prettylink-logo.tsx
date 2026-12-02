"use client"

import * as React from "react"
import { cn } from "@/lib/utils"

export function PrettyLinkLogo({ className }: { className?: string }) {
  const id = React.useId()
  const bgId = `${id}-bg`
  const shineId = `${id}-shine`

  return (
    <svg
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className={cn("size-6 shrink-0", className)}
    >
      <defs>
        <linearGradient
          id={bgId}
          x1="8"
          y1="4"
          x2="58"
          y2="60"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#C8FA50" />
          <stop offset="52%" stopColor="#84CC16" />
          <stop offset="100%" stopColor="#4D9E0B" />
        </linearGradient>
        <linearGradient
          id={shineId}
          x1="10"
          y1="4"
          x2="40"
          y2="36"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.35" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
        </linearGradient>
      </defs>

      <rect x="2" y="2" width="60" height="60" rx="16" fill={`url(#${bgId})`} />
      <rect x="2" y="2" width="60" height="60" rx="16" fill={`url(#${shineId})`} />
      <rect
        x="3"
        y="3"
        width="58"
        height="58"
        rx="15"
        stroke="#FFFFFF"
        strokeOpacity="0.32"
        strokeWidth="1.5"
      />

      <g
        transform="rotate(-45 32 32)"
        stroke="#122005"
        strokeWidth="5.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M 27.5 23.5 H 20.5 A 8.5 8.5 0 0 0 20.5 40.5 H 27.5" />
        <path d="M 36.5 23.5 H 43.5 A 8.5 8.5 0 0 1 43.5 40.5 H 36.5" />
        <path d="M 24.5 32 H 39.5" />
      </g>

      <path
        d="M 16.5 9.5 C 16.9 13.4 18.1 14.6 22 15 C 18.1 15.4 16.9 16.6 16.5 20.5 C 16.1 16.6 14.9 15.4 11 15 C 14.9 14.6 16.1 13.4 16.5 9.5 Z"
        fill="#F7FEE7"
      />
      <circle cx="48.5" cy="48" r="2.6" fill="#F7FEE7" fillOpacity="0.92" />
    </svg>
  )
}
