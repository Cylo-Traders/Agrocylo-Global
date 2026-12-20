"use client";

import { useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useMessaging } from '../../hooks/useMessaging';
import ConversationList from '../../components/ConversationList';
import ChatWindow from '../../components/ChatWindow';
import { blockUser, muteConversation, archiveConversation, reportMessage } from '../../services/messagingService';
import { useWallet } from '../../hooks/useWallet';
import { normalizeParticipantId } from '../../types/messaging';

interface MessagesPageProps {
  initialConversationId?: string;
}

export default function MessagesPage({ initialConversationId }: MessagesPageProps) {
  const { address } = useWallet();
  const currentUserId = address ? normalizeParticipantId(address) : '';
  const [activeConversationId, setActiveConversationId] = useState<string | undefined>(
    initialConversationId,
  );
  const [blockConfirmUser, setBlockConfirmUser] = useState<{ id: string; name: string } | null>(null);
  const {
    conversations,
    messages,
    currentConversation,
    isLoading,
    isLoadingConversations,
    conversationsError,
    messagesError,
    hasMore,
    typingUsers,
    loadMore,
    sendMessage,
    editMessage,
    deleteMessage,
    addReaction,
    sendTyping,
    searchMessages,
    refreshConversations,
    retryMessages,
  } = useMessaging(activeConversationId);

  const otherUser = currentUserId
    ? currentConversation?.participants.find(
        (participant) => normalizeParticipantId(participant.id) !== currentUserId,
      )
    : undefined;

  const handleBlock = async () => {
    if (!currentConversation || !otherUser) return;
    setBlockConfirmUser({ id: otherUser.id, name: otherUser.name });
  };

  const confirmBlock = async () => {
    if (!currentConversation || !blockConfirmUser) return;
    await blockUser(currentConversation.id, blockConfirmUser.id);
    setBlockConfirmUser(null);
  };

  const handleMute = async () => {
    if (!currentConversation) return;
    await muteConversation(currentConversation.id);
  };

  const handleArchive = async () => {
    if (!currentConversation) return;
    await archiveConversation(currentConversation.id);
    setActiveConversationId(undefined);
  };

  const handleReport = async (messageId: string, reason: string) => {
    if (!currentConversation) return;
    await reportMessage(currentConversation.id, messageId, reason);
  };

  return (
    <div className="h-screen flex bg-gray-50">
      {/* Sidebar - Conversation List */}
      <div className="w-80 shrink-0">
        <ConversationList
          conversations={conversations}
          currentUserId={currentUserId}
          activeId={activeConversationId}
          isLoading={isLoadingConversations}
          error={conversationsError}
          onRetry={() => { void refreshConversations(); }}
          onSelect={setActiveConversationId}
          onMute={handleMute}
          onArchive={handleArchive}
        />
      </div>

      {/* Main Chat Area */}
      <div className="flex-1 min-w-0">
        {activeConversationId && currentConversation ? (
          <ChatWindow
            messages={messages}
            currentUserId={currentUserId}
            otherUser={otherUser}
            isLoading={isLoading}
            hasMore={hasMore}
            typingUsers={typingUsers}
            error={messagesError}
            onRetry={retryMessages}
            onLoadMore={loadMore}
            onSend={sendMessage}
            onEdit={editMessage}
            onDelete={deleteMessage}
            onReact={addReaction}
            onTyping={sendTyping}
            onBlock={handleBlock}
            onReport={handleReport}
            onMute={handleMute}
            onSearch={searchMessages}
          />
        ) : (
          <div className="h-full flex items-center justify-center text-gray-400">
            <div className="text-center">
              <svg className="w-16 h-16 mx-auto mb-4 text-gray-300" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
              </svg>
              <p className="text-lg font-medium">Select a conversation</p>
              <p className="text-sm mt-1">Open a campaign conversation from an active campaign/order. Direct new threads are not available here yet.</p>
            </div>
          </div>
        )}
      </div>

      <Dialog
        open={blockConfirmUser !== null}
        onOpenChange={(open) => !open && setBlockConfirmUser(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Block User</DialogTitle>
            <DialogDescription>
              Block {blockConfirmUser?.name}? You won&apos;t receive messages
              from them.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setBlockConfirmUser(null)}
            >
              Cancel
            </Button>
            <Button variant="destructive" onClick={confirmBlock}>
              Block
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
