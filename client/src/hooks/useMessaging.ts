"use client";

import { useState, useEffect, useCallback, useRef } from 'react';
import { normalizeParticipantId, type Message, type Conversation } from '../types/messaging';
import { getAccessToken, AUTH_TOKEN_CHANGED_EVENT } from '../lib/authToken';
import { useWallet } from './useWallet';
import {
  messagingSocket,
  fetchConversations,
  fetchMessages,
  sendMessage,
  editMessage,
  deleteMessage,
  addReaction,
  markAsRead,
  searchMessages,
  sendTypingIndicator,
  type MessagingConnectionState,
} from '../services/messagingService';

export function useMessaging(conversationId?: string) {
  const { address, authenticated } = useWallet();
  const currentUserId = address ? normalizeParticipantId(address) : '';
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingConversations, setIsLoadingConversations] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [typingUsers, setTypingUsers] = useState<Set<string>>(new Set());
  const [conversationsError, setConversationsError] = useState<string | null>(null);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState<MessagingConnectionState>(() =>
    typeof messagingSocket.getConnectionState === 'function'
      ? messagingSocket.getConnectionState()
      : 'disconnected',
  );
  const cursorRef = useRef<string | undefined>(undefined);
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const isLoadingRef = useRef(false);
  const activeConversationIdRef = useRef<string | undefined>(conversationId);
  const requestIdRef = useRef(0);
  const conversationsRequestIdRef = useRef(0);
  const sessionGenerationRef = useRef(0);
  const conversationsRef = useRef<Conversation[]>([]);
  const sessionKey = authenticated && currentUserId ? currentUserId : '';
  const prevSessionKeyRef = useRef<string>(sessionKey);

  // Advance session generation synchronously during render when the wallet
  // identity or auth state changes so any in-flight request started for the
  // previous session is immediately invalidated before effects run (#1655).
  if (prevSessionKeyRef.current !== sessionKey) {
    prevSessionKeyRef.current = sessionKey;
    sessionGenerationRef.current += 1;
    conversationsRequestIdRef.current += 1;
    requestIdRef.current += 1;
  }

  // Keep active id in sync without causing re-renders
  useEffect(() => {
    activeConversationIdRef.current = conversationId;
  }, [conversationId]);

  // Keep isLoadingRef in sync for guards that read state
  useEffect(() => {
    isLoadingRef.current = isLoading;
  }, [isLoading]);

  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  const clearUnread = useCallback((targetConversationId: string) => {
    setConversations(prev => {
      if (!prev.some(c => c.id === targetConversationId && c.unreadCount !== 0)) return prev;
      return prev.map(c => (c.id === targetConversationId ? { ...c, unreadCount: 0 } : c));
    });
  }, []);

  // Mark the conversation read for the authenticated participant, and clear its
  // inbox badge once the server has recorded the new read position.
  const markConversationRead = useCallback((targetConversationId: string) => {
    const sessionGen = sessionGenerationRef.current;
    void markAsRead(targetConversationId)
      .then(() => {
        if (sessionGen !== sessionGenerationRef.current) return;
        clearUnread(targetConversationId);
      })
      .catch(() => {});
  }, [clearUnread]);

  // Clear wallet-scoped inbox and thread state whenever the active wallet
  // identity changes or the session disconnects (#1655).
  useEffect(() => {
    conversationsRef.current = [];
    setConversations([]);
    setConversationsError(null);
    setMessages([]);
    cursorRef.current = undefined;
    setHasMore(false);
    setTypingUsers(new Set());
    setMessagesError(null);
    isLoadingRef.current = false;
    setIsLoading(false);
    setIsLoadingConversations(false);
    if (typingTimerRef.current) {
      clearTimeout(typingTimerRef.current);
      typingTimerRef.current = undefined;
    }
  }, [sessionKey]);

  const loadConversations = useCallback(async () => {
    const sessionGen = sessionGenerationRef.current;
    const reqId = ++conversationsRequestIdRef.current;
    if (!authenticated || !address) {
      conversationsRef.current = [];
      setConversations([]);
      setConversationsError(null);
      setIsLoadingConversations(false);
      return;
    }
    setIsLoadingConversations(true);
    setConversationsError(null);
    try {
      const data = await fetchConversations();
      if (sessionGen !== sessionGenerationRef.current || reqId !== conversationsRequestIdRef.current) {
        return;
      }
      // The open thread is being read right now, so it never shows a badge.
      const activeId = activeConversationIdRef.current;
      setConversations(
        activeId ? data.map(c => (c.id === activeId ? { ...c, unreadCount: 0 } : c)) : data,
      );
    } catch (err) {
      if (sessionGen !== sessionGenerationRef.current || reqId !== conversationsRequestIdRef.current) {
        return;
      }
      setConversationsError(err instanceof Error ? err.message : 'Failed to load conversations');
    } finally {
      if (sessionGen === sessionGenerationRef.current && reqId === conversationsRequestIdRef.current) {
        setIsLoadingConversations(false);
      }
    }
  }, [address, authenticated]);

  useEffect(() => {
    const syncSocket = () => {
      const token = getAccessToken();
      if (authenticated && address && token) messagingSocket.connect(token);
      else messagingSocket.disconnect();
    };
    const unsubscribeState = messagingSocket.on('connection.state', (state) => {
      if (
        state === 'disconnected' ||
        state === 'connecting' ||
        state === 'connected' ||
        state === 'reconnecting' ||
        state === 'failed'
      ) {
        setConnectionState(state);
      }
    });
    syncSocket();
    window.addEventListener(AUTH_TOKEN_CHANGED_EVENT, syncSocket);
    return () => {
      window.removeEventListener(AUTH_TOKEN_CHANGED_EVENT, syncSocket);
      unsubscribeState();
      messagingSocket.disconnect();
    };
  }, [address, authenticated]);

  // Load Conversations + socket for conversation list (stable, not dependent on message loading)
  useEffect(() => {
    void loadConversations();
  }, [loadConversations]);

  // Inbox summaries: a message from the other participant bumps that
  // conversation's unread badge unless it is the one currently open (that view
  // marks it read). The server only delivers message.received to the
  // recipient, so each participant's count stays independent.
  useEffect(() => {
    if (!authenticated || !address) return;
    return messagingSocket.on('message.received', (msg: Message) => {
      if (normalizeParticipantId(msg.senderId) === currentUserId) return;
      if (!conversationsRef.current.some(c => c.id === msg.conversationId)) {
        void loadConversations();
        return;
      }
      const isActive = activeConversationIdRef.current === msg.conversationId;
      setConversations(prev => {
        const target = prev.find(c => c.id === msg.conversationId);
        if (!target) return prev;
        const updated: Conversation = {
          ...target,
          lastMessage: msg,
          updatedAt: msg.createdAt,
          unreadCount: isActive ? target.unreadCount : target.unreadCount + 1,
        };
        return [updated, ...prev.filter(c => c.id !== msg.conversationId)];
      });
    });
  }, [address, authenticated, currentUserId, loadConversations]);

  const loadMessages = useCallback(async (targetConversationId: string, cursor?: string) => {
    if (!authenticated || !address) return;
    const requestedConversationId = targetConversationId;
    const sessionGen = sessionGenerationRef.current;
    const requestId = ++requestIdRef.current;
    isLoadingRef.current = true;
    setIsLoading(true);
    setMessagesError(null);
    try {
      const { messages: newMessages, nextCursor } = await fetchMessages(
        requestedConversationId,
        cursor,
      );
      if (sessionGen !== sessionGenerationRef.current) return;
      if (activeConversationIdRef.current !== requestedConversationId) return;
      if (requestId !== requestIdRef.current) return;

      setMessages(prev => {
        const existingIds = new Set(prev.map(m => m.id));
        const unique = newMessages.filter(m => !existingIds.has(m.id));
        if (!cursor || prev.length === 0) {
          if (prev.length === 0) return unique;
          const fetchedIds = new Set(newMessages.map(m => m.id));
          return [...unique, ...prev.filter(m => !fetchedIds.has(m.id))];
        }
        return [...unique, ...prev];
      });
      cursorRef.current = nextCursor;
      setHasMore(!!nextCursor);
    } catch (err) {
      if (
        sessionGen === sessionGenerationRef.current &&
        activeConversationIdRef.current === requestedConversationId &&
        requestId === requestIdRef.current
      ) {
        setMessagesError(err instanceof Error ? err.message : 'Failed to load messages');
      }
    } finally {
      if (
        sessionGen === sessionGenerationRef.current &&
        requestId === requestIdRef.current &&
        activeConversationIdRef.current === requestedConversationId
      ) {
        isLoadingRef.current = false;
        setIsLoading(false);
      }
    }
  }, [address, authenticated]);

  // Resynchronize conversations and the open thread after the socket recovers
  // from a dropped connection so messages missed while offline are fetched.
  useEffect(() => {
    if (!authenticated || !address) return;
    return messagingSocket.on('reconnected', () => {
      void loadConversations();
      const activeId = activeConversationIdRef.current;
      if (activeId) void loadMessages(activeId);
    });
  }, [address, authenticated, loadConversations, loadMessages]);

  // Conversation-scoped history + subscriptions
  // Resets only when conversation identity changes; stable while loading toggles
  useEffect(() => {
    if (!conversationId || !authenticated || !address) {
      setMessages([]);
      cursorRef.current = undefined;
      setHasMore(false);
      setTypingUsers(new Set());
      setMessagesError(null);
      if (typingTimerRef.current) {
        clearTimeout(typingTimerRef.current);
        typingTimerRef.current = undefined;
      }
      return;
    }

    // Reset history/cursor/typing state only when conversation identity changes
    cursorRef.current = undefined;
    setMessages([]);
    setHasMore(false);
    setTypingUsers(new Set());
    setMessagesError(null);
    if (typingTimerRef.current) {
      clearTimeout(typingTimerRef.current);
      typingTimerRef.current = undefined;
    }

    const requestedConversationId = conversationId;
    void loadMessages(requestedConversationId);

    // Handle mark-as-read failures without unhandled promises
    markConversationRead(requestedConversationId);

    const unsubMessage = messagingSocket.on('message.received', (msg: Message) => {
      if (msg.conversationId === requestedConversationId) {
        setMessages(prev => {
          if (prev.some(m => m.id === msg.id)) return prev;
          return [...prev, msg];
        });
        markConversationRead(requestedConversationId);
      }
    });

    const unsubEdit = messagingSocket.on('message.edited', (msg: Message) => {
      if (msg.conversationId === requestedConversationId) {
        setMessages(prev => prev.map(m => m.id === msg.id ? msg : m));
      }
    });

    const unsubDelete = messagingSocket.on('message.deleted', ({ id, conversationId: deletedConversationId }: { id: string; conversationId: string }) => {
      if (deletedConversationId === requestedConversationId) {
        setMessages(prev => prev.filter(m => m.id !== id));
      }
    });

    const unsubTyping = messagingSocket.on('message.typing', (event: { conversationId: string; walletAddress: string; isTyping: boolean }) => {
      if (event.conversationId === requestedConversationId && normalizeParticipantId(event.walletAddress) !== currentUserId) {
        setTypingUsers(prev => {
          const next = new Set(prev);
          if (event.isTyping) {
            next.add(normalizeParticipantId(event.walletAddress));
          } else {
            next.delete(normalizeParticipantId(event.walletAddress));
          }
          return next;
        });
      }
    });

    return () => {
      unsubMessage();
      unsubEdit();
      unsubDelete();
      unsubTyping();
      if (typingTimerRef.current) {
        clearTimeout(typingTimerRef.current);
        typingTimerRef.current = undefined;
      }
    };
  }, [address, authenticated, conversationId, currentUserId, loadMessages, markConversationRead]);

  const loadMore = useCallback(() => {
    const cid = activeConversationIdRef.current;
    if (!cid || !hasMore || isLoadingRef.current) return;
    const requestedCursor = cursorRef.current;
    if (!requestedCursor) return;
    void loadMessages(cid, requestedCursor);
  }, [hasMore, loadMessages]);

  //  Send Message 

  const handleSend = useCallback(async (content: string, file?: File) => {
    if (!conversationId) return;
    if (file) throw new Error('File attachments are not supported by the messaging API.');
    const msg = await sendMessage(conversationId, content);
    setMessages(prev => {
      if (prev.some(m => m.id === msg.id)) return prev;
      return [...prev, msg];
    });
    return msg;
  }, [conversationId]);

  // Edit Message 

  const handleEdit = useCallback(async (messageId: string, newContent: string) => {
    if (!conversationId) return;
    const msg = await editMessage(conversationId, messageId, newContent);
    setMessages(prev => prev.map(m => m.id === msg.id ? msg : m));
    return msg;
  }, [conversationId]);

  // Delete Message 

  const handleDelete = useCallback(async (messageId: string) => {
    if (!conversationId) return;
    await deleteMessage(conversationId, messageId);
    setMessages(prev => prev.filter(m => m.id !== messageId));
  }, [conversationId]);

  //  React 

  const handleReact = useCallback(async (messageId: string, emoji: string) => {
    if (!conversationId) return;
    await addReaction(conversationId, messageId, emoji);
    setMessages(prev => prev.map(m => {
      if (m.id !== messageId) return m;
      const hasReaction = m.reactions.some(r => normalizeParticipantId(r.userId) === currentUserId && r.emoji === emoji);
      return {
        ...m,
        reactions: hasReaction
          ? m.reactions.filter(r => !(normalizeParticipantId(r.userId) === currentUserId && r.emoji === emoji))
          : [...m.reactions, { userId: address ?? '', emoji }],
      };
    }));
  }, [address, conversationId, currentUserId]);

  // Search 

  const handleSearch = useCallback(async (query: string) => {
    if (!conversationId || !query.trim()) return [];
    return await searchMessages(conversationId, query);
  }, [conversationId]);

  // Typing Indicator 

  const handleTyping = useCallback(() => {
    if (!conversationId) return;
    
    sendTypingIndicator(conversationId, true);
    
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
    typingTimerRef.current = setTimeout(() => {
      sendTypingIndicator(conversationId, false);
    }, 3000);
  }, [conversationId]);

  // Cleanup typing timer on unmount
  useEffect(() => {
    return () => {
      if (typingTimerRef.current) {
        clearTimeout(typingTimerRef.current);
        typingTimerRef.current = undefined;
      }
    };
  }, []);

  const retryConnection = useCallback(() => {
    if (typeof messagingSocket.retry === 'function') {
      messagingSocket.retry();
    }
  }, []);

  // Current Conversation 

  const currentConversation = conversations.find(c => c.id === conversationId);

  return {
    conversations,
    messages,
    currentConversation,
    isLoading,
    isLoadingConversations,
    hasMore,
    typingUsers,
    error: messagesError ?? conversationsError,
    conversationsError,
    messagesError,
    connectionState,
    retryConnection,
    loadMore,
    sendMessage: handleSend,
    editMessage: handleEdit,
    deleteMessage: handleDelete,
    addReaction: handleReact,
    searchMessages: handleSearch,
    sendTyping: handleTyping,
    refreshConversations: loadConversations,
    retryMessages: () => {
      const cid = activeConversationIdRef.current;
      if (cid) void loadMessages(cid);
    },
  };
}
