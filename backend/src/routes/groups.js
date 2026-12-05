const express = require('express');
const router = express.Router();
const controller = require('../controllers/collaborationController');
const auth = require('../middleware/auth');

// Typing in "Add member" asks for matching accounts: a short window keeps it from being used to list everyone.
const suggestLimiter = require('express-rate-limit')({ windowMs: 60 * 1000, max: process.env.NODE_ENV === 'production' ? 90 : 1000, standardHeaders: true, legacyHeaders: false, message: { success: false, error: { message: 'Too many searches. Wait a moment.' } } });

// Every collaboration endpoint needs a logged-in user; access to a specific group is then checked in the service layer.
router.use(auth);

router.get('/', controller.listGroups);
router.post('/', controller.createGroup);
router.get('/:groupId', controller.getGroup);
router.patch('/:groupId', controller.updateGroup);
router.delete('/:groupId', controller.deleteGroup);
router.post('/:groupId/transfer', controller.transferOwnership);
router.post('/:groupId/leave', controller.leaveGroup);

router.get('/:groupId/subgroups', controller.listSubgroups);
router.post('/:groupId/subgroups', controller.createSubgroup);

router.get('/:groupId/members', controller.listMembers);
router.get('/:groupId/member-suggestions', suggestLimiter, controller.suggestUsers);
router.post('/:groupId/members', controller.addMember);
router.get('/:groupId/members/:userId/access', controller.memberAccessOverview);
router.patch('/:groupId/members/:userId', controller.setMemberRole);
router.delete('/:groupId/members/:userId', controller.removeMember);
router.post('/:groupId/members/:userId/approve', controller.approveMember);

router.get('/:groupId/invitations', controller.listGroupInvitations);
router.post('/:groupId/invitations', controller.inviteToGroup);
router.delete('/:groupId/invitations/:invitationId', controller.revokeInvitation);

router.get('/:groupId/projects', controller.listGroupProjects);
router.post('/:groupId/projects', controller.createGroupProject);
router.put('/:groupId/projects/:projectId/admins/:userId', controller.assignProjectAdmin);
router.delete('/:groupId/projects/:projectId/admins/:userId', controller.removeProjectAdmin);
router.get('/:groupId/credits', controller.groupCreditsOverview);
router.post('/:groupId/credits', controller.changeGroupCredits);
router.get('/:groupId/credits/history', controller.groupCreditsHistory);
router.post('/:groupId/projects/:projectId/credits', controller.manageProjectCredits);

module.exports = router;
