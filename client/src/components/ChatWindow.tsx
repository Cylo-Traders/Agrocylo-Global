"use client";

import { useState, useEffect, useRef, useCallback } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { normalizeParticipantId, type Message, type User } from '../types/messaging';
import type { MessageSearchResult } from '../services/messagingService';

function normalizeSearchResponse(
  response: MessageSearchResult | Message[],
): MessageSearchResult {
  if (Array.isArray(response)) {
    return { messages: response };
  }
  return {
    messages: response.messages,
    nextCursor: response.nextCursor,
    totalCount: response.totalCount,
  };
}

function mergeUniqueMessages(existing: Message[], incoming: Message[]): Message[] {
  const seen = new Set(existing.map((m) => m.id));
  const next = [...existing];
  for (const msg of incoming) {
    if (!seen.has(msg.id)) {
      seen.add(msg.id);
      next.push(msg);
    }
  }
  return next;
}

interface ChatWindowProps {
  messages: Message[];
  currentUserId: string;
  otherUser?: User;
  isLoading: boolean;
  hasMore: boolean;
  typingUsers: Set<string>;
  error?: string | null;
  onRetry?: () => void;
  onLoadMore: () => void;
  onSend: (content: string, file?: File) => Promise<Message | undefined>;
  onEdit: (messageId: string, content: string) => Promise<Message | undefined>;
  onDelete: (messageId: string) => Promise<void>;
  onReact: (messageId: string, emoji: string) => void;
  onTyping: () => void;
  onBack?: () => void;
  onBlock?: () => void;
  onReport?: (messageId: string, reason: string) => Promise<void> | void;
  onSearch?: (query: string, cursor?: string) => Promise<MessageSearchResult | Message[]>;
}

const EMOJI_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🎉'];

export default function ChatWindow({
  messages,
  currentUserId,
  otherUser,
  isLoading,
  hasMore,
  typingUsers,
  error = null,
  onRetry,
  onLoadMore,
  onSend,
  onEdit,
  onDelete,
  onReact,
  onTyping,
  onBack,
  onBlock,
  onReport,
  onSearch,
}: ChatWindowProps) {
  const [input, setInput] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');
  const [showEmojiPicker, setShowEmojiPicker] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeSearchQuery, setActiveSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<Message[]>([]);
  const [searchNextCursor, setSearchNextCursor] = useState<string | undefined>(undefined);
  const [searchTotalCount, setSearchTotalCount] = useState<number | undefined>(undefined);
  const [isSearching, setIsSearching] = useState(false);
  const [isLoadingMoreSearch, setIsLoadingMoreSearch] = useState(false);
  const [searchSubmitted, setSearchSubmitted] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [selectedSearchMessage, setSelectedSearchMessage] = useState<Message | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [reportingMessage, setReportingMessage] = useState<Message | null>(null);
  const [reportReason, setReportReason] = useState('');
  const [isSubmittingReport, setIsSubmittingReport] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  const [reportSuccess, setReportSuccess] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const searchRequestRef = useRef(0);
  const reportSubmittingRef = useRef(false);
  const visibleMessages = [
    ...messages,
    ...(selectedSearchMessage && !messages.some((message) => message.id === selectedSearchMessage.id)
      ? [selectedSearchMessage]
      : []),
  ].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

  // Auto-scroll to bottom on new messages
  useEffect(() => {
    if (!hasMore) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages.length, hasMore]);

  useEffect(() => {
    if (!highlightedMessageId) return;
    const target = Array.from(
      messagesContainerRef.current?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [],
    ).find((element) => element.dataset.messageId === highlightedMessageId);
    target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [highlightedMessageId, visibleMessages.length]);

  // Handle scroll for pagination
  const handleScroll = useCallback(() => {
    const container = messagesContainerRef.current;
    if (!container || isLoading || !hasMore) return;
    
    if (container.scrollTop < 100) {
      onLoadMore();
    }
  }, [isLoading, hasMore, onLoadMore]);

  const handleSend = async () => {
    if (!input.trim()) return;
    try {
      await onSend(input.trim());
      setInput('');
      setSelectedFile(null);
      setSendError(null);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Failed to send message');
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    } else {
      onTyping();
    }
  };

  const startEdit = (msg: Message) => {
    setEditingId(msg.id);
    setEditContent(msg.content);
  };

  const saveEdit = async () => {
    if (!editingId || !editContent.trim()) return;
    
    try {
      await onEdit(editingId, editContent.trim());
      setEditingId(null);
      setEditContent('');
    } catch (err) {
      console.error('Failed to edit:', err);
    }
  };

  const handleSearch = async () => {
    const trimmed = searchQuery.trim();
    if (!trimmed || !onSearch) return;
    
    const requestId = ++searchRequestRef.current;
    setActiveSearchQuery(trimmed);
    setIsSearching(true);
    setIsLoadingMoreSearch(false);
    setSearchSubmitted(true);
    setSearchError(null);
    setSearchResults([]);
    setSearchNextCursor(undefined);
    setSearchTotalCount(undefined);
    try {
      const response = normalizeSearchResponse(await onSearch(trimmed));
      if (requestId === searchRequestRef.current) {
        setSearchResults(mergeUniqueMessages([], response.messages));
        setSearchNextCursor(response.nextCursor);
        setSearchTotalCount(response.totalCount);
      }
    } catch (err) {
      if (requestId === searchRequestRef.current) {
        setSearchError(err instanceof Error ? err.message : 'Search failed');
      }
    } finally {
      if (requestId === searchRequestRef.current) setIsSearching(false);
    }
  };

  const handleLoadMoreSearch = async () => {
    if (!onSearch || !activeSearchQuery || !searchNextCursor || isSearching || isLoadingMoreSearch) {
      return;
    }

    const requestId = ++searchRequestRef.current;
    setIsLoadingMoreSearch(true);
    setSearchError(null);
    try {
      const response = normalizeSearchResponse(
        await onSearch(activeSearchQuery, searchNextCursor),
      );
      if (requestId === searchRequestRef.current) {
        setSearchResults((prev) => mergeUniqueMessages(prev, response.messages));
        setSearchNextCursor(response.nextCursor);
        if (typeof response.totalCount === 'number') {
          setSearchTotalCount(response.totalCount);
        }
      }
    } catch (err) {
      if (requestId === searchRequestRef.current) {
        setSearchError(err instanceof Error ? err.message : 'Search failed');
      }
    } finally {
      if (requestId === searchRequestRef.current) setIsLoadingMoreSearch(false);
    }
  };

  const clearSearch = () => {
    searchRequestRef.current++;
    setIsSearching(false);
    setIsLoadingMoreSearch(false);
    setSearchQuery('');
    setActiveSearchQuery('');
    setSearchResults([]);
    setSearchNextCursor(undefined);
    setSearchTotalCount(undefined);
    setSearchSubmitted(false);
    setSearchError(null);
    setSelectedSearchMessage(null);
    setHighlightedMessageId(null);
  };

  const openSearchResult = (message: Message) => {
    searchRequestRef.current++;
    setIsSearching(false);
    setIsLoadingMoreSearch(false);
    setSelectedSearchMessage(message);
    setHighlightedMessageId(message.id);
    setSearchQuery('');
    setActiveSearchQuery('');
    setSearchResults([]);
    setSearchNextCursor(undefined);
    setSearchTotalCount(undefined);
    setSearchSubmitted(false);
    setSearchError(null);
  };

  const formatMessageTime = (date: Date) => {
    return new Date(date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };

  const isOwnMessage = (msg: Message) =>
    normalizeParticipantId(msg.senderId) === normalizeParticipantId(currentUserId);

  const openReportDialog = (msg: Message) => {
    setReportingMessage(msg);
    setReportReason('');
    setReportError(null);
    setReportSuccess(null);
  };

  const closeReportDialog = () => {
    if (reportSubmittingRef.current || isSubmittingReport) return;
    setReportingMessage(null);
    setReportReason('');
    setReportError(null);
  };

  const handleReportSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onReport || !reportingMessage || reportSubmittingRef.current) return;

    const trimmedReason = reportReason.trim();
    if (!trimmedReason) {
      setReportError('Please provide a reason for reporting this message.');
      return;
    }

    reportSubmittingRef.current = true;
    setIsSubmittingReport(true);
    setReportError(null);
    try {
      await onReport(reportingMessage.id, trimmedReason);
      setReportingMessage(null);
      setReportReason('');
      setReportSuccess('Message reported. Thank you for your feedback.');
    } catch (err) {
      setReportError(err instanceof Error ? err.message : 'Failed to report message');
    } finally {
      reportSubmittingRef.current = false;
      setIsSubmittingReport(false);
    }
  };

  return (
    <div className="flex flex-col h-full min-w-0 bg-gray-50">
      {/* Header  */}
      <div className="px-3 sm:px-6 py-3 sm:py-4 bg-white border-b border-gray-200 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label="Back to conversations"
              className="md:hidden p-2 -ml-1 rounded-lg hover:bg-gray-100 text-gray-600 shrink-0"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
              </svg>
            </button>
          )}
          <div className="relative shrink-0">
            <div className="w-10 h-10 rounded-full bg-gradient-to-br from-green-400 to-blue-500 flex items-center justify-center text-white font-semibold">
              {otherUser?.name?.charAt(0).toUpperCase() || '?'}
            </div>
            {otherUser?.isOnline && (
              <div className="absolute bottom-0 right-0 w-2.5 h-2.5 bg-green-500 rounded-full border-2 border-white" />
            )}
          </div>
          <div className="min-w-0">
            <h3 className="font-semibold text-gray-900 truncate">{otherUser?.name || 'Unknown'}</h3>
            <p className="text-xs text-gray-500 truncate">
              {otherUser?.isOnline ? 'Online' : otherUser?.lastSeen ? `Last seen ${new Date(otherUser.lastSeen).toLocaleDateString()}` : 'Offline'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {/* Search */}
          <div className="relative">
            <input
              type="text"
              placeholder="Search messages..."
              value={searchQuery}
              onChange={(e) => {
                searchRequestRef.current++;
                setIsSearching(false);
                setIsLoadingMoreSearch(false);
                setSearchQuery(e.target.value);
                setActiveSearchQuery('');
                setSearchResults([]);
                setSearchNextCursor(undefined);
                setSearchTotalCount(undefined);
                setSearchSubmitted(false);
                setSearchError(null);
                setSelectedSearchMessage(null);
                setHighlightedMessageId(null);
              }}
              onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
              className="pl-8 sm:pl-9 pr-3 sm:pr-4 py-2 bg-gray-100 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 w-28 sm:w-48"
            />
            <svg className="w-4 h-4 text-gray-400 absolute left-2.5 sm:left-3 top-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
          </div>

          {/* Actions dropdown */}
          <div className="relative group">
            <button className="p-2 hover:bg-gray-100 rounded-lg">
              <svg className="w-5 h-5 text-gray-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 5v.01M12 12v.01M12 19v.01M12 6a1 1 0 110-2 1 1 0 010 2zm0 7a1 1 0 110-2 1 1 0 010 2zm0 7a1 1 0 110-2 1 1 0 010 2z" />
              </svg>
            </button>
            <div className="absolute right-0 mt-2 w-48 bg-white rounded-lg shadow-lg border border-gray-200 hidden group-hover:block z-50">
              {onBlock && (
                <button onClick={onBlock} className="w-full px-4 py-2 text-left text-sm hover:bg-gray-50 text-red-600 flex items-center gap-2">
                  <span>🚫</span> Block user
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/*  Search Results  */}
      {(isSearching || searchError || searchSubmitted || searchResults.length > 0) && (
        <div className="bg-yellow-50 px-4 py-3 border-b border-yellow-200" aria-live="polite">
          <div className="flex items-center justify-between">
            <span className="text-sm text-yellow-800">
              {isSearching ? 'Searching messages…'
                : searchError ? `Search failed: ${searchError}`
                  : searchResults.length
                    ? typeof searchTotalCount === 'number' && searchTotalCount > searchResults.length
                      ? `Showing ${searchResults.length} of ${searchTotalCount} results`
                      : `${searchResults.length} results found`
                    : 'No messages found'}
            </span>
            <button onClick={clearSearch} className="text-sm text-yellow-700 hover:text-yellow-900">
              Clear
            </button>
          </div>
          {searchResults.length > 0 && (
            <>
              <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto">
                {searchResults.map((result) => (
                  <li key={result.id}>
                    <button
                      type="button"
                      onClick={() => openSearchResult(result)}
                      className="w-full rounded px-2 py-1 text-left text-sm hover:bg-yellow-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-yellow-700"
                    >
                      <span className="block truncate">{result.content}</span>
                      <time className="text-xs text-yellow-800" dateTime={new Date(result.createdAt).toISOString()}>
                        {new Date(result.createdAt).toLocaleString()}
                      </time>
                    </button>
                  </li>
                ))}
              </ul>
              {searchNextCursor && (
                <div className="mt-2 flex justify-center">
                  <button
                    type="button"
                    disabled={isLoadingMoreSearch}
                    onClick={() => void handleLoadMoreSearch()}
                    className="rounded border border-yellow-300 bg-white px-3 py-1 text-xs font-medium text-yellow-900 hover:bg-yellow-100 disabled:opacity-50"
                  >
                    {isLoadingMoreSearch ? 'Loading more results…' : 'Load more results'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Report feedback banner */}
      {reportSuccess && (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center justify-between border-b border-green-200 bg-green-50 px-4 py-2 text-sm text-green-800"
        >
          <span>{reportSuccess}</span>
          <button
            type="button"
            onClick={() => setReportSuccess(null)}
            className="text-xs font-medium text-green-700 hover:text-green-900"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Messages Area  */}
      <div
        ref={messagesContainerRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto px-6 py-4 space-y-4"
      >
        {error ? (
          <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-center">
            <p className="text-sm text-red-800" role="alert">{error}</p>
            {onRetry && (
              <button onClick={onRetry} className="mt-3 rounded bg-red-600 px-3 py-1.5 text-sm text-white hover:bg-red-700">
                Retry
              </button>
            )}
          </div>
        ) : null}
        {isLoading && messages.length === 0 && (
          <div className="py-8 text-center text-sm text-gray-500">Loading messages...</div>
        )}
        {!isLoading && !error && messages.length === 0 && (
          <div className="py-8 text-center text-sm text-gray-500">No messages yet. Send the first message.</div>
        )}
        {isLoading && hasMore && (
          <div className="text-center py-2">
            <div className="inline-block w-6 h-6 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
          </div>
        )}

        {visibleMessages.map((msg) => {
          const own = isOwnMessage(msg);
          const showPicker = showEmojiPicker === msg.id;

          return (
            <div
              key={msg.id}
              data-message-id={msg.id}
              className={`flex ${own ? 'justify-end' : 'justify-start'} group ${highlightedMessageId === msg.id ? 'rounded-xl ring-4 ring-yellow-400' : ''}`}
            >
              <div className={`max-w-[70%] ${own ? 'bg-blue-500 text-white' : 'bg-white text-gray-900'} rounded-2xl px-4 py-2.5 shadow-sm relative`}>
                {/* Edit mode */}
                {editingId === msg.id ? (
                  <div className="flex items-center gap-2">
                    <input
                      value={editContent}
                      onChange={(e) => setEditContent(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && saveEdit()}
                      className="flex-1 px-2 py-1 rounded border text-gray-900 text-sm"
                      autoFocus
                    />
                    <button onClick={saveEdit} className="text-green-500 text-sm">✓</button>
                    <button onClick={() => setEditingId(null)} className="text-red-500 text-sm">✕</button>
                  </div>
                ) : (
                  <>
                    {/* File attachment */}
                    {msg.type === 'file' && msg.fileUrl && (
                      <a
                        href={msg.fileUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={`flex items-center gap-2 p-2 rounded-lg mb-2 ${own ? 'bg-blue-600' : 'bg-gray-100'}`}
                      >
                        <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                        </svg>
                        <div className="text-sm">
                          <p className="font-medium truncate">{msg.fileName}</p>
                          <p className="text-xs opacity-75">{msg.fileSize && `${(msg.fileSize / 1024).toFixed(1)} KB`}</p>
                        </div>
                      </a>
                    )}

                    {/* Text content */}
                    <p className="text-sm leading-relaxed whitespace-pre-wrap">{msg.content}</p>

                    {/* Edited indicator */}
                    {msg.isEdited && (
                      <span className={`text-xs ${own ? 'text-blue-200' : 'text-gray-400'} ml-2`}>edited</span>
                    )}

                    {/* Reactions */}
                    {msg.reactions.length > 0 && (
                      <div className="flex gap-1 mt-1.5 flex-wrap">
                        {msg.reactions.map((r, i) => (
                          <span key={i} className={`text-xs px-1.5 py-0.5 rounded-full ${own ? 'bg-blue-600' : 'bg-gray-100'}`}>
                            {r.emoji}
                          </span>
                        ))}
                      </div>
                    )}

                    {/* Time & Read receipts */}
                    <div className={`flex items-center gap-1 mt-1 justify-end ${own ? 'text-blue-200' : 'text-gray-400'}`}>
                      <span className="text-xs">{formatMessageTime(msg.createdAt)}</span>
                      {own && (
                        <span>
                          {msg.readBy.length > 1 ? (
                            <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20">
                              <path d="M18 3a1 1 0 00-1.447-.894L8.763 6H5a3 3 0 000 6h.28l.817 4.908A1 1 0 007.755 18h.486a1 1 0 00.928-1.371L7.763 10H18a1 1 0 001-1V4a1 1 0 00-1-1zM5 10a1 1 0 010-2h2.5a1 1 0 010 2H5z" />
                            </svg>
                          ) : (
                            <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                            </svg>
                          )}
                        </span>
                      )}
                    </div>
                  </>
                )}

                {/* Hover actions */}
                {!editingId && (
                  <div className={`absolute ${own ? 'left-0 -translate-x-full' : 'right-0 translate-x-full'} top-2 hidden group-hover:flex items-center gap-1 px-2`}>
                    <button
                      onClick={() => setShowEmojiPicker(showPicker ? null : msg.id)}
                      className="p-1 hover:bg-gray-100 rounded text-gray-500"
                    >
                      😊
                    </button>
                    {own && (
                      <>
                        <button onClick={() => startEdit(msg)} className="p-1 hover:bg-gray-100 rounded text-gray-500">
                          ✏️
                        </button>
                        <button onClick={() => onDelete(msg.id)} className="p-1 hover:bg-gray-100 rounded text-red-500">
                          🗑️
                        </button>
                      </>
                    )}
                    {onReport && (
                      <button
                        type="button"
                        onClick={() => openReportDialog(msg)}
                        aria-label="Report message"
                        title="Report message"
                        className="p-1 hover:bg-gray-100 rounded text-gray-500"
                      >
                        ⚠️
                      </button>
                    )}
                  </div>
                )}

                {/* Emoji picker */}
                {showPicker && (
                  <div className="absolute bottom-full mb-2 left-1/2 -translate-x-1/2 bg-white rounded-lg shadow-lg border border-gray-200 p-2 flex gap-1 z-50">
                    {EMOJI_REACTIONS.map(emoji => (
                      <button
                        key={emoji}
                        onClick={() => { onReact(msg.id, emoji); setShowEmojiPicker(null); }}
                        className="hover:bg-gray-100 p-1 rounded text-lg"
                      >
                        {emoji}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {/* Typing indicator */}
        {typingUsers.size > 0 && (
          <div className="flex justify-start">
            <div className="bg-white rounded-2xl px-4 py-3 shadow-sm">
              <div className="flex gap-1">
                <span className="w-2 h-2 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: '0ms' }} />
                <span className="w-2 h-2 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: '150ms' }} />
                <span className="w-2 h-2 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: '300ms' }} />
              </div>
            </div>
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Input Area  */}
      <div className="px-3 sm:px-6 py-3 sm:py-4 bg-white border-t border-gray-200">
        {sendError && <p className="mb-2 text-sm text-red-700" role="alert">{sendError}</p>}
        <div className="flex items-end gap-2">
          <div className="flex-1 relative">
            <textarea
              value={input}
              onChange={(e) => { setInput(e.target.value); onTyping(); }}
              onKeyDown={handleKeyDown}
              placeholder="Type a message..."
              rows={1}
              className="w-full px-4 py-2.5 bg-gray-100 rounded-2xl resize-none focus:outline-none focus:ring-2 focus:ring-blue-500 max-h-32"
              style={{ minHeight: '44px' }}
            />
          </div>

          <button
            onClick={handleSend}
            disabled={!input.trim()}
            className="p-2.5 bg-blue-500 text-white rounded-full hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8" />
            </svg>
          </button>
        </div>
        <p className="mt-2 text-xs text-gray-500">Attachments are not available yet.</p>
      </div>

      <Dialog
        open={reportingMessage !== null}
        onOpenChange={(open) => {
          if (!open) closeReportDialog();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Report Message</DialogTitle>
            <DialogDescription>
              Tell us why you are reporting this message.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleReportSubmit} className="space-y-4">
            {reportingMessage && (
              <p className="rounded-md bg-gray-100 px-3 py-2 text-sm text-gray-700 line-clamp-3">
                {reportingMessage.content}
              </p>
            )}
            <div className="space-y-2">
              <Label htmlFor="report-message-reason">Reason</Label>
              <Textarea
                id="report-message-reason"
                value={reportReason}
                onChange={(e) => setReportReason(e.target.value)}
                placeholder="Describe the issue (e.g. spam, harassment, scam)..."
                maxLength={1000}
                disabled={isSubmittingReport}
                required
              />
            </div>
            {reportError && (
              <p role="alert" className="text-sm text-red-600">
                {reportError}
              </p>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={closeReportDialog}
                disabled={isSubmittingReport}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="destructive"
                disabled={isSubmittingReport || !reportReason.trim()}
              >
                {isSubmittingReport ? 'Submitting...' : 'Submit Report'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// chat feature
