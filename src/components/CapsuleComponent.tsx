import React, { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/tauri';
import './CapsuleComponent.css';
import ContextMenu from './ContextMenu';
import { useSenseVoiceStreamingAsr } from '../hooks/useSenseVoiceStreamingAsr';
import { clampPercent, clampPositionToViewport } from '../lib/asrHelpers';

interface Shard {
  w: number;
  h: number;
  x: number;
  y: number;
  r: number;
  o: number;
  b: number;
  d: number;
  variant: number;
}

interface Position {
  x: number;
  y: number;
}

interface InteractiveRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const CapsuleComponent: React.FC = () => {
  const [isExpanded, setIsExpanded] = useState(false);
  const [showText, setShowText] = useState(false);
  const [isAnimating, setIsAnimating] = useState(false);
  // 收缩末尾"平滑回正"的过渡态：用于消除 recording 动画结束瞬间的 scale 跳变
  const [isSettling, setIsSettling] = useState(false);
  // 拖拽偏移：同时作用于球体与碎翼，让它们保持相对位置不变
  const [dragOffset, setDragOffset] = useState<Position>({ x: 0, y: 0 });
  // 位置状态（用于保存到 localStorage）
  const [position, setPosition] = useState<Position>({ x: 0, y: 0 });
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  
  // 碎翼相对球体的"全局偏移"（方案一的整体调控）
  // M: 右为正；N: 下为正 单位px
  const M = 5;
  const N = -40;
  const shardsRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLSpanElement>(null);
  const orbRef = useRef<HTMLButtonElement>(null);
  const crystalBallRef = useRef<HTMLSpanElement>(null);
  const activeAnimationsRef = useRef<Animation[]>([]);
  const animationRunIdRef = useRef(0);
  const isOpeningRef = useRef(false);
  const isClosingRef = useRef(false);
  const interactionLockRef = useRef(false);
  const [fullText, setFullText] = useState(''); // 完整的识别结果文本
  const [typingText, setTypingText] = useState(''); // 正在显示的打字文本
  const asr = useSenseVoiceStreamingAsr();
  const downloadPercent = asr.downloadProgress ? clampPercent(asr.downloadProgress.percent) : 0;
  const dragStateRef = useRef<{
    pointerId: number | null;
    startClientX: number;
    startClientY: number;
    startOffsetX: number;
    startOffsetY: number;
    moved: boolean;
  }>({
    pointerId: null,
    startClientX: 0,
    startClientY: 0,
    startOffsetX: 0,
    startOffsetY: 0,
    moved: false,
  });
  const positionRef = useRef<Position>({ x: 0, y: 0 });

  const shards = useMemo<Shard[]>(
    () => [
      // 调整碎片位置以适应小窗口（300px 宽度）
      { w: 35, h: 14, x: -80, y: -35, r: -15, o: 0.9, b: 2.2, d: 0.0, variant: 1 },
      { w: 50, h: 18, x: -100, y: -10, r: -8, o: 0.7, b: 2.8, d: 0.1, variant: 2 },
      { w: 28, h: 12, x: -85, y: 12, r: 10, o: 0.5, b: 3.2, d: 0.2, variant: 3 },
      { w: 16, h: 28, x: -60, y: -50, r: -45, o: 0.4, b: 3.0, d: 0.15, variant: 4 },
    ],
    [],
  );

  // 从 localStorage 恢复位置
  useEffect(() => {
    const savedPosition = localStorage.getItem('capsulePosition');
    if (savedPosition) {
      try {
        const pos = JSON.parse(savedPosition);
        if (!Number.isFinite(pos?.x) || !Number.isFinite(pos?.y)) {
          localStorage.removeItem('capsulePosition');
          return;
        }

        const clamped = clampPositionToViewport(
          pos as Position,
          window.innerWidth,
          window.innerHeight,
        );
        // 只有当位置不是 (0,0) 时才恢复
        if (clamped.x !== 0 || clamped.y !== 0) {
          setPosition(clamped);
          positionRef.current = clamped;
          setDragOffset({ x: 0, y: 0 });
        }
      } catch (e) {
        console.error('Failed to parse saved position:', e);
      }
    }
  }, []);

  useEffect(() => {
    if (!isExpanded) return;

    if (asr.downloadProgress) {
      setFullText(asr.displayText || `下载模型 ${downloadPercent.toFixed(1)}%`);
      return;
    }
    if (asr.status === 'connecting') {
      setFullText(asr.displayText || '正在准备识别...');
      return;
    }
    if (asr.status === 'recording') {
      setFullText(asr.displayText || '正在聆听...');
      return;
    }
    if (asr.status === 'stopping') {
      if (asr.displayText) {
        setFullText(asr.displayText);
      }
      return;
    }
    if (asr.status === 'error') {
      setFullText(asr.error ? `识别失败：${asr.error}` : '识别失败');
      return;
    }
    if (asr.displayText) {
      setFullText(asr.displayText);
    }
  }, [asr.displayText, asr.downloadProgress, asr.error, asr.status, downloadPercent, isExpanded]);

  // 窗口尺寸变化时，确保胶囊仍在可视区域内
  useEffect(() => {
    const handleResize = () => {
      if (positionRef.current.x === 0 && positionRef.current.y === 0) return;

      const clamped = clampPositionToViewport(
        positionRef.current,
        window.innerWidth,
        window.innerHeight,
      );
      if (clamped.x !== positionRef.current.x || clamped.y !== positionRef.current.y) {
        setPosition(clamped);
        positionRef.current = clamped;
      }
    };

    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // 保存位置到 localStorage
  useEffect(() => {
    if (position.x !== 0 || position.y !== 0) {
      localStorage.setItem('capsulePosition', JSON.stringify(position));
    }
  }, [position]);

  const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  const getRectCenter = (rect: DOMRect) => ({ 
    x: rect.left + rect.width / 2, 
    y: rect.top + rect.height / 2 
  });

  const cancelActiveAnimations = () => {
    animationRunIdRef.current += 1;
    activeAnimationsRef.current.forEach((animation) => animation.cancel());
    activeAnimationsRef.current = [];
  };

  const resetVisualAnimationState = () => {
    cancelActiveAnimations();
    const shardsEl = shardsRef.current;
    const barEl = barRef.current;
    const ballEl = crystalBallRef.current;

    if (shardsEl) {
      shardsEl.style.opacity = '';
      shardsEl.style.transform = '';
      shardsEl.style.filter = '';
      shardsEl.style.willChange = '';
    }
    if (barEl) {
      barEl.style.opacity = '';
      barEl.style.transform = '';
      barEl.style.filter = '';
      barEl.style.willChange = '';
    }
    if (ballEl) {
      ballEl.style.transform = '';
    }
    setIsSettling(false);
  };

  const animateMorph = async (direction: 'open' | 'close') => {
    const shardsEl = shardsRef.current;
    const barEl = barRef.current;
    const orbEl = orbRef.current;
    if (!shardsEl || !barEl || !orbEl) return;

    // 让 bar 在测量时可见（但保持透明），避免 rect 为 0
    barEl.style.visibility = 'visible';

    const shardsRect = shardsEl.getBoundingClientRect();
    const barRect = barEl.getBoundingClientRect();

    const shardsC = getRectCenter(shardsRect);
    const barC = getRectCenter(barRect);

    const dx = barC.x - shardsC.x;
    const dy = barC.y - shardsC.y;

    const sx = Math.max(0.12, barRect.width / Math.max(1, shardsRect.width));
    const sy = Math.max(0.12, barRect.height / Math.max(1, shardsRect.height));

    const ease = 'cubic-bezier(0.2, 1.2, 0.2, 1)';
    // 关键：碎翼容器本身会被拖拽偏移（React inline style）移动。
    // WAAPI 的 transform 动画必须把这个偏移包含进关键帧，否则动画结束（fill:forwards）会把布局"锁死"在错误位置。
    const base = `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)`;
    const shardsStart = `${base} scale(1)`;
    const shardsEnd = `${base} translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`;

    shardsEl.style.willChange = 'transform, opacity, filter';
    barEl.style.willChange = 'transform, opacity, filter';

    if (direction === 'open') {
      // 1) 碎翼整体收拢到 bar 左侧线附近 + 淡出
      const a1 = shardsEl.animate(
        [
          { transform: shardsStart, opacity: 1, filter: 'blur(0px)' },
          { transform: shardsEnd, opacity: 0.0, filter: 'blur(6px)' },
        ],
        { duration: 520, easing: ease, fill: 'forwards' },
      );

      // 2) 文本框从同一"出生点"向右长出来（从极窄到正常）
      barEl.style.opacity = '0';
      const a2 = barEl.animate(
        [
          { transform: 'translate3d(0,-50%,0) scaleX(0.02)', opacity: 0 },
          { transform: 'translate3d(0,-50%,0) scaleX(1)', opacity: 1 },
        ],
        { duration: 520, easing: ease, fill: 'forwards', delay: 120 },
      );
      activeAnimationsRef.current = [a1, a2];

      await Promise.allSettled([a1.finished, a2.finished]);
      // 释放动画对 transform 的"占用"，让 React/CSS 重新接管（尤其是拖拽后的 transform）
      a1.cancel();
      a2.cancel();
      activeAnimationsRef.current = [];
      shardsEl.style.opacity = '0';
      barEl.style.opacity = '1';
    } else {
      // close: 文本框收回到线，再让碎翼从该点"散开"回来
      const a2 = barEl.animate(
        [
          { transform: 'translate3d(0,-50%,0) scaleX(1)', opacity: 1 },
          { transform: 'translate3d(0,-50%,0) scaleX(0.02)', opacity: 0 },
        ],
        { duration: 420, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', fill: 'forwards' },
      );

      const a1 = shardsEl.animate(
        [
          { transform: shardsEnd, opacity: 0.0, filter: 'blur(6px)' },
          { transform: shardsStart, opacity: 1, filter: 'blur(0px)' },
        ],
        { duration: 520, easing: ease, fill: 'forwards', delay: 120 },
      );
      activeAnimationsRef.current = [a1, a2];

      await Promise.allSettled([a1.finished, a2.finished]);
      a1.cancel();
      a2.cancel();
      activeAnimationsRef.current = [];
      barEl.style.opacity = '0';
      shardsEl.style.opacity = '1';
    }

    // 清理 will-change，保留 drift/vibrate 的动画能力
    shardsEl.style.willChange = '';
    barEl.style.willChange = '';
  };

  const handleClick = async () => {
    let shouldOpen = !isExpanded;

    if (isAnimating) {
      if (!isClosingRef.current && !isOpeningRef.current) return;

      const wasClosing = isClosingRef.current;
      const wasOpening = isOpeningRef.current;
      isClosingRef.current = false;
      isOpeningRef.current = false;
      resetVisualAnimationState();
      setIsAnimating(false);
      setShowText(false);

      if (wasClosing) {
        setIsExpanded(false);
        shouldOpen = true;
      } else if (wasOpening) {
        setIsExpanded(true);
        shouldOpen = false;
      }
    }
    
    if (shouldOpen) {
      isOpeningRef.current = true;
      isClosingRef.current = false;
      resetVisualAnimationState();
      const runId = ++animationRunIdRef.current;
      setIsAnimating(true);
      setIsExpanded(true);
      setShowText(false);
      setFullText(''); // 清空之前的文本
      setTypingText(''); // 清空打字文本
      void asr.start();
      ;(async () => {
        await nextFrame();
        await nextFrame();
        await animateMorph('open');
        if (runId !== animationRunIdRef.current) return;
        setShowText(true);
        setIsAnimating(false);
        isOpeningRef.current = false;
      })();
    } else {
      const runId = ++animationRunIdRef.current;
      setIsAnimating(true);
      isOpeningRef.current = false;
      isClosingRef.current = true;
      void asr.stop();
      ;(async () => {
        setShowText(false);
        await nextFrame();
        await nextFrame();
        if (runId !== animationRunIdRef.current) return;
        await animateMorph('close');
        if (runId !== animationRunIdRef.current) return;
        // 收回末尾：把"当前缩放帧"补间回初始态，避免直径/缩放的突变
        const ballEl = crystalBallRef.current;
        const cs = ballEl ? window.getComputedStyle(ballEl) : null;
        const currentTransform = cs?.transform && cs.transform !== 'none' ? cs.transform : 'scale(1)';

        // 先切回 idle（宽高 96 -> 84 走 CSS transition），同时用 WAAPI 把 transform 从"当前帧"补间到 scale(1)
        setIsSettling(true);
        setIsExpanded(false);
        await nextFrame();
        if (runId !== animationRunIdRef.current) return;

        // 关键：在 animateMorph 完成后就允许拖动，收尾补间在后台继续
        setIsAnimating(false);

        let settleAnim: Animation | null = null;
        if (ballEl) {
          // 固定住当前帧，防止 recording class 移除瞬间 transform 回跳
          ballEl.style.transform = currentTransform;
          // idle 的目标是 scale(0.875)（视觉直径 84），收尾补间到该值会更"像回到初始态"
          settleAnim = ballEl.animate(
            [
              // 让 94 -> 84 的收尾更像"呼吸"：逐步收敛并在最后停住（不循环）
              { transform: currentTransform, offset: 0 },
              { transform: 'scale(0.92)', offset: 0.55 },
              { transform: 'scale(0.89)', offset: 0.78 },
              { transform: 'scale(0.875)', offset: 1 },
            ],
            { duration: 520, easing: 'ease-in-out', fill: 'forwards' },
          );
          activeAnimationsRef.current = settleAnim ? [settleAnim] : [];
        }

        // 关键：不要直接 cancel()，否则会回到旧的 inline transform（currentTransform）造成"突变"
        await Promise.allSettled([settleAnim?.finished, sleep(560)]);
        if (runId !== animationRunIdRef.current) return;
        if (ballEl) {
          // 把最终态落到样式上，再撤销动画效果
          ballEl.style.transform = 'scale(0.875)';
        }
        settleAnim?.cancel();
        activeAnimationsRef.current = [];
        // 清理 inline，让 CSS 接管（此时 CSS 也是 scale(0.875)，不会跳变）
        if (ballEl) ballEl.style.transform = '';

        setIsSettling(false);
        isClosingRef.current = false;
      })();
    }
  };

  // ASR partial 更新频繁，直接稳定替换文本，避免每次重启逐字动画造成闪烁。
  useEffect(() => {
    if (!isExpanded || !showText) {
      setTypingText('');
      return;
    }

    setTypingText(fullText || '正在识别...');
  }, [isExpanded, showText, fullText]);

  const handlePointerDown = (e: React.PointerEvent) => {
    const canInterruptAnimation = isAnimating && (isClosingRef.current || isOpeningRef.current);
    if (isAnimating && !canInterruptAnimation) return;
    // 只处理主键（鼠标左键/触摸/触控笔）
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    const st = dragStateRef.current;
    st.pointerId = e.pointerId;
    st.startClientX = e.clientX;
    st.startClientY = e.clientY;
    st.moved = false;

    // 打开/关闭动画中的点击只用于打断并切换方向，不参与拖拽/交互锁。
    if (canInterruptAnimation) {
      if (e.currentTarget instanceof HTMLElement) {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      }
      return;
    }

    if (!interactionLockRef.current) {
      interactionLockRef.current = true;
      invoke('set_interaction_lock', { active: true }).catch((err) => {
        console.warn('Failed to enable interaction lock:', err);
      });
    }

    // 获取场景元素的当前位置
    const sceneEl = e.currentTarget.closest('.scene') as HTMLElement;
    if (sceneEl) {
      const rect = sceneEl.getBoundingClientRect();
      // 记录场景中心在窗口中的位置
      st.startOffsetX = rect.left + rect.width / 2;
      st.startOffsetY = rect.top + rect.height / 2;
    } else {
      // 如果没有场景元素，使用保存的位置或窗口中心
      st.startOffsetX = position.x !== 0 ? position.x : window.innerWidth / 2;
      st.startOffsetY = position.y !== 0 ? position.y : window.innerHeight / 2;
    }
    st.moved = false;

    // 捕获指针，确保移出按钮区域也能持续拖动
    if (e.currentTarget instanceof HTMLElement) {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    }
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    const st = dragStateRef.current;
    if (st.pointerId == null || e.pointerId !== st.pointerId) return;

    // 直接使用鼠标移动的像素距离，1:1 映射（不乘以任何比例）
    const dx = e.clientX - st.startClientX;
    const dy = e.clientY - st.startClientY;
    if (!st.moved && dx * dx + dy * dy >= 9) st.moved = true; // 3px 阈值

    // 计算新位置：起始位置 + 鼠标移动距离（1:1 映射，不乘以任何比例）
    const newX = st.startOffsetX + dx;
    const newY = st.startOffsetY + dy;
    
    // 限制在窗口范围内
    const maxX = window.innerWidth - 150;
    const maxY = window.innerHeight - 150;
    const clampedX = Math.max(75, Math.min(newX, maxX));
    const clampedY = Math.max(75, Math.min(newY, maxY));
    
    // 更新位置（场景中心的位置）
    setPosition({ x: clampedX, y: clampedY });
    positionRef.current = { x: clampedX, y: clampedY };
    
    // dragOffset 保持为 0，因为场景本身在移动，碎片和球体不需要额外偏移
    setDragOffset({ x: 0, y: 0 });
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    const st = dragStateRef.current;
    if (st.pointerId == null || e.pointerId !== st.pointerId) return;

    // 如果没有发生实际拖动，则视为点击（保持原来的点击展开/收起行为）
    if (!st.moved) handleClick();

    st.pointerId = null;

    if (interactionLockRef.current) {
      interactionLockRef.current = false;
      invoke('set_interaction_lock', { active: false }).catch((err) => {
        console.warn('Failed to disable interaction lock:', err);
      });
    }
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ x: e.clientX, y: e.clientY });
  };

  // 上报可交互区域：球体始终不穿透，文本条/右键菜单在显示时也保持可点击
  useEffect(() => {
    const toWindowRect = (rect: DOMRect, padding = 0): InteractiveRect => ({
      left: rect.left - padding,
      top: rect.top - padding,
      right: rect.right + padding,
      bottom: rect.bottom + padding,
    });

    const syncInteractiveRegions = () => {
      const regions: InteractiveRect[] = [];

      const orbRect = orbRef.current?.getBoundingClientRect();
      if (orbRect) {
        regions.push(toWindowRect(orbRect, 14));
      }

      if (isExpanded && showText) {
        const barRect = barRef.current?.getBoundingClientRect();
        if (barRect && barRect.width > 0 && barRect.height > 0) {
          regions.push(toWindowRect(barRect, 12));
        }
      }

      const menuEl = document.querySelector('.context-menu') as HTMLElement | null;
      if (menuEl) {
        const menuRect = menuEl.getBoundingClientRect();
        if (menuRect.width > 0 && menuRect.height > 0) {
          regions.push(toWindowRect(menuRect, 8));
        }
      }

      invoke('update_interactive_regions', { regions }).catch((err) => {
        console.warn('Failed to sync interactive regions:', err);
      });
    };

    syncInteractiveRegions();
    const interval = setInterval(syncInteractiveRegions, 120);

    return () => {
      clearInterval(interval);
      if (interactionLockRef.current) {
        interactionLockRef.current = false;
        invoke('set_interaction_lock', { active: false }).catch(() => {});
      }
    };
  }, [position, isExpanded, showText, contextMenu, isAnimating, isSettling, typingText]);

  // 计算样式位置 - 默认居中显示
  const style: React.CSSProperties = {};
  
  if (position.x !== 0 || position.y !== 0) {
    // 如果已拖动过，使用保存的位置（场景中心的位置）
    style.left = `${position.x}px`;
    style.top = `${position.y}px`;
    style.transform = 'translate(-50%, -50%)'; // 保持居中，但位置改变
  } else {
    // 默认居中
    style.left = '50%';
    style.top = '50%';
    style.transform = 'translate(-50%, -50%)';
  }

  return (
    <>
      <div 
        className={`scene ${isExpanded ? 'is-recording' : 'is-idle'}`}
        onContextMenu={handleContextMenu}
        style={style}
      >
        {/* 中心组件区域 */}
        <div className={`capsule-container ${isExpanded ? 'is-expanded' : ''}`}>
          <div
            ref={shardsRef}
            className="shards"
            aria-hidden="true"
            style={{ transform: 'translate3d(0, 0, 0)' }}
          >
            {shards.map((s, i) => (
              <span
                key={i}
                className={`shard shard-v${s.variant ?? 1} ${isExpanded ? 'shard-vibrate' : ''}`}
                style={{
                  width: `${s.w}px`,
                  height: `${s.h}px`,
                  transform: `translate3d(${s.x + M}px, ${s.y + N}px, 0) rotate(${s.r}deg)`,
                  ['--tx' as string]: `${s.x + M}px`,
                  ['--ty' as string]: `${s.y + N}px`,
                  ['--r' as string]: `${s.r}deg`,
                  ['--blur' as string]: `${s.b ?? 0}px`,
                  opacity: s.o,
                  animationDelay: `${s.d}s`,
                }}
              />
            ))}
          </div>

          {/* 关键：球永远固定在同一个"中心锚点"，展开态只让转写条从右侧延展 */}
          <div
            className="orb-anchor"
            style={{
              transform: 'translate(-50%, -50%)',
            }}
          >
            <button
              type="button"
              className={`orb-button ${isExpanded ? 'is-recording' : 'is-idle'}`}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              aria-expanded={isExpanded}
              ref={orbRef}
            >
              {!isExpanded && <span className="soundwave-pulse" aria-hidden="true" />}

              <span
                className={`crystal-ball ${isExpanded ? 'recording' : ''} ${isSettling ? 'settling' : ''}`}
                aria-hidden="true"
                ref={crystalBallRef}
              >
                <span className="ball-overlay" />
                <span className={`ball-spec ${isExpanded ? 'intense' : ''}`} />
                <span className={`ball-inner-shadow ${isExpanded ? 'recording' : ''}`} />
                <span className={`eight-note ${isExpanded ? 'recording' : ''}`}>8</span>
              </span>

              {/* 为了做"碎翼 -> 文本框"变形：bar 始终存在，用 visibility 控制，不参与点击 */}
              <span
                ref={barRef}
                className={`transcription-bar ${isExpanded && showText ? 'transcription-visible' : ''}`}
                style={{ visibility: isExpanded ? 'visible' : 'hidden' }}
              >
                <span className="rec-dot" />
                <span className="transcription-body">
                  <span className="transcription-text">{typingText || (showText ? '正在识别...' : '')}</span>
                  {asr.downloadProgress && (
                    <span
                      className="download-progress"
                      aria-label={`模型下载进度 ${downloadPercent.toFixed(1)}%`}
                    >
                      <span
                        className="download-progress-fill"
                        style={{ width: `${downloadPercent}%` }}
                      />
                    </span>
                  )}
                </span>
                <span className="mini-bars" aria-hidden="true">
                  <span className="mb b1" />
                  <span className="mb b2" />
                  <span className="mb b3" />
                </span>
              </span>
            </button>
          </div>
        </div>
      </div>
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={() => setContextMenu(null)}
        />
      )}
    </>
  );
};

export default CapsuleComponent;
