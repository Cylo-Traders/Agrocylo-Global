import React from 'react';
import { normalizeParticipantId, type Conversation } from '../types/messaging';

interface ConversationListProps {
  conversations: Conversation[];
  currentUserId: string;
  activeId?: string;
  isLoading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onSelect: (id: string) => void;
  onArchive?: (id: string) => void;
}

export default function ConversationList({
  conversations,
  currentUserId,
  activeId,
  isLoading = false,
  error = null,
  onRetry,
  onSelect,
  onArchive,
}: ConversationListProps) {
  const formatTime = (date: Date) => {
    const now = new Date();
    const d = new Date(date);
    const diff = now.getTime() - d.getTime();
    
    if (diff < 86400000) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (diff < 604800000) return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()];
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  };

  const truncate = (text: string, max = 40) => {
    return text.length > max ? text.slice(0, max) + '...' : text;
  };

  return (
    <div className="w-full min-w-0 h-full bg-white md:border-r md:border-gray-200 flex flex-col overflow-hidden">
      <div className="p-4 border-b border-gray-200">
        <h2 className="text-lg font-semibold text-gray-900">Messages</h2>
        <p className="text-sm text-gray-500 mt-1">{conversations.length} conversations</p>
      </div>

      <div className="flex-1 overflow-y-auto">
        {error ? (
          <div className="p-8 text-center">
            <p className="text-sm text-red-700" role="alert">{error}</p>
            {onRetry && (
              <button onClick={onRetry} className="mt-3 rounded bg-blue-600 px-3 py-1.5 text-sm text-white hover:bg-blue-700">
                Retry
              </button>
            )}
          </div>
        ) : isLoading && conversations.length === 0 ? (
          <div className="p-8 text-center text-gray-400">
            <p>Loading conversations...</p>
          </div>
        ) : conversations.length === 0 ? (
          <div className="p-8 text-center text-gray-400">
            <p>No conversations yet</p>
            <p className="text-sm mt-1">Open an active campaign/order to start a supported conversation.</p>
          </div>
        ) : (
          conversations.map((conv) => {
            const otherParticipant = currentUserId
              ? conv.participants.find(
                  (participant) => normalizeParticipantId(participant.id) !== currentUserId,
                )
              : undefined;
            const isActive = conv.id === activeId;
            const isUnread = conv.unreadCount > 0;

            return (
              <div
                key={conv.id}
                onClick={() => onSelect(conv.id)}
                className={`
                  relative p-4 cursor-pointer transition-colors border-b border-gray-100
                  hover:bg-gray-50
                  ${isActive ? 'bg-blue-50 border-l-4 border-l-blue-500' : 'border-l-4 border-l-transparent'}
                  ${isUnread ? 'bg-blue-50/50' : ''}
                  ${conv.isArchived ? 'opacity-60' : ''}
                `}
              >
                <div className="flex items-start gap-3">
                  <div className="relative shrink-0">
                    <div className="w-12 h-12 rounded-full bg-gradient-to-br from-green-400 to-blue-500 flex items-center justify-center text-white font-semibold">
                      {otherParticipant?.name?.charAt(0).toUpperCase() || '?'}
                    </div>
                    {otherParticipant?.isOnline && (
                      <div className="absolute bottom-0 right-0 w-3 h-3 bg-green-500 rounded-full border-2 border-white" />
                    )}
                  </div>

                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between">
                      <h3 className={`font-medium truncate ${isUnread ? 'text-gray-900' : 'text-gray-700'}`}>
                        {otherParticipant?.name || 'Unknown'}
                      </h3>
                      <span className="text-xs text-gray-400 shrink-0">
                        {conv.lastMessage ? formatTime(conv.lastMessage.createdAt) : ''}
                      </span>
                    </div>

                    <p className={`text-sm mt-1 truncate ${isUnread ? 'text-gray-900 font-medium' : 'text-gray-500'}`}>
                      {conv.lastMessage?.content || 'No messages yet'}
                    </p>

                    <div className="flex items-center gap-2 mt-2">
                      {conv.unreadCount > 0 && (
                        <span className="px-2 py-0.5 bg-blue-500 text-white text-xs rounded-full font-medium">
                          {conv.unreadCount}
                        </span>
                      )}
                      {conv.isMuted && (
                        <span className="text-gray-400">
                          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" />
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2" />
                          </svg>
                        </span>
                      )}
                      {onArchive && (
                        <button
                          type="button"
                          aria-label={`Archive conversation with ${otherParticipant?.name || 'Unknown'}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            onArchive(conv.id);
                          }}
                          className="ml-auto text-xs text-gray-500 hover:text-gray-900 underline"
                        >
                          Archive
                        </button>
                      )}
                      {otherParticipant?.role === 'farmer' && (
                        <span className="px-1.5 py-0.5 bg-green-100 text-green-700 text-xs rounded">Farmer</span>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}