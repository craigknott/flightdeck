export default {
  meta: {
    type: 'suggestion',
    docs: { description: 'Reject script comments so that names and structure carry the meaning.' },
    schema: [],
    messages: { noComment: 'Write code without comments.' },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (comment.type === 'Line' || comment.type === 'Block') {
            context.report({ loc: comment.loc, messageId: 'noComment' });
          }
        }
      },
    };
  },
};
