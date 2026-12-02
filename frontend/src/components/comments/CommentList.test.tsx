import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CommentList } from './CommentList';

describe('CommentList', () => {
  it('keeps each comment at the minimum height used by the mobile scroll cap', () => {
    render(
      <CommentList
        comments={[
          {
            id: 'comment-1',
            taskId: 'task-1',
            body: 'Comment body',
            createdAt: '2026-11-25T10:00:00.000Z',
            author: {
              id: 'user-1',
              displayId: 'U1',
              fullName: 'Ada Lovelace',
              avatarUrl: null,
            },
          },
        ]}
      />,
    );

    expect(screen.getByTestId('comment-comment-1')).toHaveClass('min-h-16');
  });
});
