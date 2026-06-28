import React, { useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/tauri';
import { appWindow } from '@tauri-apps/api/window';
import './ContextMenu.css';

interface ContextMenuProps {
  x: number;
  y: number;
  onClose: () => void;
}

const ContextMenu: React.FC<ContextMenuProps> = ({ x, y, onClose }) => {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        onClose();
      }
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };

    // 延迟添加事件监听器，避免立即触发
    setTimeout(() => {
      document.addEventListener('mousedown', handleClickOutside);
      document.addEventListener('keydown', handleEscape);
    }, 0);

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [onClose]);

  const handleMinimize = async () => {
    try {
      // 隐藏到系统托盘而不是最小化
      await appWindow.hide();
      onClose();
    } catch (error) {
      console.error('隐藏失败:', error);
    }
  };

  const handleQuit = async () => {
    try {
      await invoke('quit_app');
    } catch (error) {
      console.error('退出失败:', error);
    }
  };

  return (
    <div
      ref={menuRef}
      className="context-menu"
      style={{
        left: `${x}px`,
        top: `${y}px`,
      }}
    >
      <div className="context-menu-item" onClick={handleMinimize}>
        <svg className="context-menu-icon" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M6 19H18V17H6V19Z" fill="currentColor"/>
        </svg>
        <span>最小化</span>
      </div>
      <div className="context-menu-divider"></div>
      <div className="context-menu-item context-menu-item-danger" onClick={handleQuit}>
        <svg className="context-menu-icon" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M19 6.41L17.59 5L12 10.59L6.41 5L5 6.41L10.59 12L5 17.59L6.41 19L12 13.41L17.59 19L19 17.59L13.41 12L19 6.41Z" fill="currentColor"/>
        </svg>
        <span>退出</span>
      </div>
    </div>
  );
};

export default ContextMenu;
